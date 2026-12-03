namespace ZProxy

open System
open System.Buffers.Binary
open System.IO
open System.Net.Http
open System.Text
open System.Text.Json
open System.Net.Sockets
open Microsoft.AspNetCore.Builder
open Microsoft.AspNetCore.Http
open Microsoft.AspNetCore.Hosting
open Microsoft.AspNetCore.Server.Kestrel.Core
open Microsoft.Extensions.Logging
open System.Threading
open System.Threading.Tasks

/// Compose the optional workers. Ordinary proxy requests do not load Bun or OMP.
module Omp =
    [<Literal>]
    let MaxRequestBytes = 64L * 1024L * 1024L

    type private Capture(source: Stream, folder: string) =
        inherit Stream()
        let path = Path.Combine(folder, "request-" + Guid.NewGuid().ToString("N"))
        let options = FileStreamOptions(Mode = FileMode.CreateNew, Access = FileAccess.Write,
                                         Share = (FileShare.Read ||| FileShare.Delete),
                                         Options = (FileOptions.Asynchronous ||| FileOptions.DeleteOnClose),
                                         UnixCreateMode = Nullable(UnixFileMode.UserRead ||| UnixFileMode.UserWrite))
        let file = new FileStream(path, options)
        let ready = TaskCompletionSource<int64>(TaskCreationOptions.RunContinuationsAsynchronously)
        let mutable length = 0L
        let mutable disposed = 0
        member _.WaitAsync(ct: CancellationToken) = ready.Task.WaitAsync(ct)
        member _.OpenRead() =
            new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite ||| FileShare.Delete, 16384, FileOptions.Asynchronous)
        override _.CanRead = true
        override _.CanWrite = false
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Flush() = ()
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Write(_, _, _) = raise (NotSupportedException())
        override this.Read(buffer, offset, count) = this.ReadAsync(buffer, offset, count, CancellationToken.None).GetAwaiter().GetResult()
        override this.ReadAsync(buffer, offset, count, ct) = this.ReadAsync(buffer.AsMemory(offset, count), ct).AsTask()
        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) = ValueTask<int>(task {
            try
                let! count = source.ReadAsync(buffer, ct)
                if count > 0 then
                    if length + int64 count > MaxRequestBytes then
                        raise (InvalidDataException("The OMP request exceeds 64 MiB."))
                    do! file.WriteAsync(buffer.Slice(0, count), ct)
                    length <- length + int64 count
                elif buffer.Length > 0 then
                    do! file.FlushAsync(ct)
                    ready.TrySetResult(length) |> ignore
                return count
            with error ->
                ready.TrySetException(error) |> ignore
                return raise error
        })
        override _.Dispose(disposing) =
            if disposing && Interlocked.Exchange(&disposed, 1) = 0 then
                ready.TrySetCanceled() |> ignore
                file.Dispose()
            base.Dispose(disposing)

    type private OwnedBody(source: Stream, close: unit -> unit) =
        inherit Stream()
        let mutable disposed = 0
        override _.CanRead = true
        override _.CanWrite = false
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Flush() = ()
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Write(_, _, _) = raise (NotSupportedException())
        override _.Read(buffer, offset, count) = source.Read(buffer, offset, count)
        override _.ReadAsync(buffer, offset, count, ct) = source.ReadAsync(buffer, offset, count, ct)
        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) = source.ReadAsync(buffer, ct)
        override _.Dispose(disposing) =
            if disposing && Interlocked.Exchange(&disposed, 1) = 0 then close ()
            base.Dispose(disposing)

    let private own (response: HttpResponseMessage) close ct = task {
        let original = response.Content
        let! source = original.ReadAsStreamAsync(ct)
        let content = new StreamContent(new OwnedBody(source, fun () -> try original.Dispose() finally close ()))
        for header in original.Headers do content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
        response.Content <- content
        return response
    }

    let private captureKey = HttpRequestOptionsKey<Capture>("zproxy.omp.request")

    let private requestPlugin (worker: OmpWorker.Worker) =
        { new IProxyPlugin with
            member _.Wrap(next) = fun request ct -> task {
                let original = request.Content
                if original = null then return! next request ct
                else
                    if original.Headers.ContentLength.HasValue && original.Headers.ContentLength.Value > MaxRequestBytes then
                        raise (InvalidDataException("The OMP request exceeds 64 MiB."))
                    let mutable prepared: HttpResponseMessage option = None
                    let mutable captured: Capture option = None
                    let close () =
                        captured |> Option.iter _.Dispose()
                        prepared |> Option.iter _.Dispose()
                        original.Dispose()
                    try
                        if worker.PrepareRequests then
                            let write (stream: Stream) (token: CancellationToken) = original.CopyToAsync(stream, token)
                            let! response, _ = worker.SendAsync("/request", [ "Content-Type", "application/json" ], write, ct)
                            prepared <- Some response
                        match prepared with
                        | Some response when not response.IsSuccessStatusCode ->
                            prepared <- None
                            try return! own response original.Dispose ct
                            with error ->
                                response.Dispose()
                                return raise error
                        | _ ->
                            let input = prepared |> Option.map _.Content |> Option.defaultValue original
                            let! source = input.ReadAsStreamAsync(ct)
                            let capture = new Capture(source, worker.Folder)
                            captured <- Some capture
                            let content = new StreamContent(new Flow.BorrowedStream(capture))
                            for header in input.Headers do
                                if not (header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) then
                                    content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                            request.Content <- content
                            request.Options.Set(captureKey, capture)
                            let! response = next request ct
                            try return! own response close ct
                            with error ->
                                response.Dispose()
                                return raise error
                    with error ->
                        close ()
                        return raise error
            } }

    let forgeEligible (root: JsonElement) =
        if root.ValueKind <> JsonValueKind.Object then false
        else
            match root.TryGetProperty("model"), root.TryGetProperty("tools") with
            | (true, model), (true, tools) when model.ValueKind = JsonValueKind.String && tools.ValueKind = JsonValueKind.Array ->
                let choice = root.TryGetProperty("tool_choice")
                model.GetString().StartsWith("muse-code/", StringComparison.OrdinalIgnoreCase)
                && model.GetString().Length > "muse-code/".Length
                && tools.GetArrayLength() > 0
                && not (match choice with true, value when value.ValueKind = JsonValueKind.String -> value.GetString() = "none" | _ -> false)
            | _ -> false

    let private forgePlugin (worker: OmpWorker.Worker) =
        { new IProxyPlugin with
            member _.Wrap(next) = fun request ct -> task {
                if request.Content = null || Contracts.requestPath request <> "/v1/chat/completions" then
                    return! next request ct
                else
                    let original = request.Content
                    let! input = original.ReadAsStreamAsync(ct)
                    let capture = new Capture(input, worker.Folder)
                    let buffer = Array.zeroCreate<byte> 16384
                    let mutable reading = true
                    try
                        while reading do
                            let! count = capture.ReadAsync(buffer.AsMemory(), ct)
                            if count = 0 then reading <- false
                    with error ->
                        capture.Dispose()
                        original.Dispose()
                        raise error
                    let source = capture.OpenRead()
                    let! eligible = task {
                        try
                            use! document = JsonDocument.ParseAsync(source, cancellationToken = ct)
                            return forgeEligible document.RootElement
                        with :? JsonException -> return false
                    }
                    source.Position <- 0L
                    if not eligible then
                        let content = new StreamContent(new Flow.BorrowedStream(source))
                        for header in original.Headers do content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                        request.Content <- content
                        try
                            let! response = next request ct
                            return! own response (fun () -> source.Dispose(); capture.Dispose(); original.Dispose()) ct
                        with error ->
                            source.Dispose()
                            capture.Dispose()
                            original.Dispose()
                            return raise error
                    else
                        let socketPath = Path.Combine(worker.Folder, "forge-" + Guid.NewGuid().ToString("N") + ".sock")
                        let correlation = Guid.NewGuid().ToString("N")
                        let builder = WebApplication.CreateSlimBuilder(WebApplicationOptions(ContentRootPath = AppContext.BaseDirectory, Args = [||]))
                        builder.Logging.ClearProviders() |> ignore
                        builder.WebHost.ConfigureKestrel(fun server -> server.ListenUnixSocket(socketPath, fun endpoint -> endpoint.Protocols <- HttpProtocols.Http1)) |> ignore
                        let app = builder.Build()
                        app.Run(RequestDelegate(fun (context: HttpContext) -> (task {
                            if context.Request.Method <> "POST" || context.Request.Path.Value <> "/" + correlation then
                                context.Response.StatusCode <- 404
                            else
                                use attempt = new HttpRequestMessage(HttpMethod.Post, request.RequestUri)
                                for header in request.Headers do attempt.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
                                attempt.Content <- new StreamContent(new Flow.BorrowedStream(context.Request.Body))
                                attempt.Content.Headers.ContentType <- System.Net.Http.Headers.MediaTypeHeaderValue("application/json")
                                use linked = CancellationTokenSource.CreateLinkedTokenSource(ct, context.RequestAborted)
                                use! response = next attempt linked.Token
                                context.Response.StatusCode <- int response.StatusCode
                                for name, value in HttpUtils.responseHeaders response do context.Response.Headers.Append(name, value)
                                do! response.Content.CopyToAsync(context.Response.Body, linked.Token)
                        } :> Task)))
                        try
                            do! app.StartAsync(ct)
                            let write (stream: Stream) (token: CancellationToken) = source.CopyToAsync(stream, token)
                            let! response, _ = worker.SendAsync("/forge", [ "Content-Type", "application/json"; "X-Zproxy-Forge-Socket", socketPath; "X-Zproxy-Forge-Id", correlation ], write, ct)
                            return response
                        finally
                            (app :> IDisposable).Dispose()
                            source.Dispose()
                            capture.Dispose()
                            original.Dispose()
                            if File.Exists(socketPath) then File.Delete(socketPath)
            } }

    let private decoder (worker: OmpWorker.Worker) =
        { new IResponseDecoder with
            member _.Id = "omp-response"
            member _.Version = 1
            member _.Decode(request, metadata, raw, ct) = task {
                let capture =
                    match request.Options.TryGetValue(captureKey) with
                    | true, value -> value
                    | _ -> raise (InvalidDataException("The OMP decoder has no request context."))
                try
                    let! length = capture.WaitAsync(ct)
                    if OmpMetadata.needsRequestPreparation metadata.Recipe then worker.EnableRequestPreparation()
                    let envelope = OmpMetadata.envelope (Contracts.requestPath request) length metadata raw
                    let write (stream: Stream) (token: CancellationToken) : Task = task {
                        let prefix = Array.zeroCreate<byte> 4
                        BinaryPrimitives.WriteUInt32BigEndian(prefix.AsSpan(), uint32 envelope.Length)
                        do! stream.WriteAsync(prefix.AsMemory(), token)
                        do! stream.WriteAsync(envelope.AsMemory(), token)
                        use input = capture.OpenRead()
                        do! input.CopyToAsync(stream, 16384, token)
                        do! raw.Content.CopyToAsync(stream, token)
                    }
                    let! response, _ = worker.SendAsync("/decode", [ "Content-Type", "application/octet-stream" ], write, ct)
                    try return! own response raw.Dispose ct
                    with error ->
                        response.Dispose()
                        return raise error
                with error ->
                    raw.Dispose()
                    return raise error
            } }

    let private remoteHandler (worker: OmpWorker.Worker) : RemoteHandler =
        fun identity request ct -> task {
            let nickname = Convert.ToBase64String(Encoding.UTF8.GetBytes(identity.Nickname)).TrimEnd('=').Replace('+', '-').Replace('/', '_')
            let headers = HttpUtils.requestHeaders request @
                          [ "X-Zproxy-User-Id", identity.Id; "X-Zproxy-User-Nickname", nickname ]
            let write (stream: Stream) (token: CancellationToken) =
                if request.Content = null then Task.CompletedTask
                else request.Content.CopyToAsync(stream, token)
            let! response, received = worker.SendAsync(Contracts.requestPath request, headers, write, ct)
            try
                let markers = received |> List.filter (fun (name, _) -> name.Equals("X-Zproxy-Decode", StringComparison.OrdinalIgnoreCase))
                let! metadata = task {
                    match markers with
                    | [] ->
                        let streaming = response.Content.Headers.ContentType <> null && response.Content.Headers.ContentType.MediaType = "text/event-stream"
                        return Contracts.identity(Guid.NewGuid().ToString("N"), streaming)
                    | [ _, "1" ] ->
                        let! body = response.Content.ReadAsStreamAsync(ct)
                        return! OmpMetadata.readPrefix body ct
                    | _ -> return raise (InvalidDataException("Invalid OMP response marker."))
                }
                return ({ Response = response; Metadata = metadata }: Contracts.RemoteReply)
            with error ->
                response.Dispose()
                return raise error
        }

    let private runWorker (options: Options.OmpOptions) role (run: OmpWorker.Worker -> CancellationToken -> Task) (ct: CancellationToken) = task {
        let environment name fallback =
            let value = Environment.GetEnvironmentVariable(name)
            if String.IsNullOrWhiteSpace(value) then fallback else value
        let directory =
            if options.Directory <> "" then options.Directory
            else environment "ZPROXY_OMP_DIR" (Path.Combine(AppContext.BaseDirectory, "omp"))
        let bun =
            if options.Bun <> "" then options.Bun
            else environment "ZPROXY_BUN" (Path.Combine(directory, "bin", "bun"))
        use worker = new OmpWorker.Worker({ options with Directory = directory; Bun = bun }, role)
        do! worker.StartAsync(ct)
        use lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct)
        let work = run worker lifetime.Token
        let! first = Task.WhenAny(work, worker.Completion)
        let failed = not ct.IsCancellationRequested && not (obj.ReferenceEquals(first, work))
        if failed then lifetime.Cancel()
        do! work
        if failed then raise (IOException("The OMP worker stopped unexpectedly."))
    }

    let runClient (options: Options.ClientOptions) ct =
        match options.Omp with
        | None -> Client.run options [] ct :> Task
        | Some plugin -> runWorker plugin "local" (fun worker token ->
            let plugins = if worker.ForgePrepared then [ forgePlugin worker; requestPlugin worker ] else [ requestPlugin worker ]
            Client.runWithDecoders options plugins [ decoder worker ] token :> Task) ct

    /// One bounded read of the remote routing summary over the same private
    /// socket as completions. Every failure mode yields `None`, so a disabled
    /// or broken plugin never turns into a wrong number on the admin page.
    let private routingSource (worker: OmpWorker.Worker) (ct: CancellationToken) = task {
        try
            // The endpoint is read-only and answers GET only; any other method is
            // a 404. The body is read through a bounded buffer: a wrong or hostile
            // reply cannot make this process hold an unbounded string.
            // The admin panel needs the full snapshot: per-route strategy graphs,
            // per-model channels, and per-account units. `/status` is the
            // whitelisted aggregate for the public report, so it is not enough.
            let! reply, _ = worker.SendAsync("GET", "/admin-status", [], (fun _ _ -> Task.CompletedTask), ct)
            use reply = reply
            if not reply.IsSuccessStatusCode then return None
            else
                use! stream = reply.Content.ReadAsStreamAsync(ct)
                use body = new System.IO.MemoryStream(16384)
                let chunk = Array.zeroCreate<byte> 8192
                let mutable total = 0
                let mutable overflow = false
                let mutable reading = true
                while reading do
                    let! read = stream.ReadAsync(Memory<byte>(chunk, 0, chunk.Length), ct)
                    if read = 0 then reading <- false
                    else
                        total <- total + read
                        if total > 524288 then
                            // Stop at the first byte past the limit. The rest of the
                            // reply is discarded with the response, never buffered.
                            overflow <- true
                            reading <- false
                        else body.Write(chunk, 0, read)
                let text = if overflow then "" else System.Text.Encoding.UTF8.GetString(body.GetBuffer(), 0, int body.Length).Trim()
                if text.Length = 0 || not (text.StartsWith("{", StringComparison.Ordinal)) then
                    return None
                else
                    // Only a JSON object that states its own availability is data.
                    // An HTML error page or a truncated body is a failed read.
                    use document = JsonDocument.Parse(text, JsonDocumentOptions(MaxDepth = 32))
                    if document.RootElement.ValueKind <> JsonValueKind.Object then return None
                    else
                        match document.RootElement.TryGetProperty("available") with
                        | true, value when value.ValueKind = JsonValueKind.True
                                           || value.ValueKind = JsonValueKind.False -> return Some text
                        | _ -> return None
        with
        | :? OperationCanceledException when ct.IsCancellationRequested -> return raise (OperationCanceledException ct)
        | _ -> return None
    }

    let runServer (options: Options.ServerOptions) ct =
        match options.Omp with
        | None -> Server.run options ct :> Task
        | Some plugin -> runWorker plugin "remote" (fun worker token ->
            Server.runWithRouting options (remoteHandler worker) (Some(routingSource worker)) token :> Task) ct
