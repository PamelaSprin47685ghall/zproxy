namespace ZProxy

open System
open System.Collections.Generic
open System.IO
open System.Net
open System.Net.Http
open System.Security.Cryptography
open System.Threading
open System.Threading.Tasks

/// Transparent byte-prefix request-body delta encoding over the cross-border tunnel.
/// Pure byte memcpy + SHA-256 verification: zero JSON parsing, zero SSE decoding.
module Delta =
    [<Literal>]
    let SessionHeader = "X-Zproxy-Delta-Session"
    [<Literal>]
    let SeqHeader = "X-Zproxy-Delta-Seq"
    [<Literal>]
    let BaseHeader = "X-Zproxy-Delta-Base"
    [<Literal>]
    let KeepHeader = "X-Zproxy-Delta-Keep"
    [<Literal>]
    let LenHeader = "X-Zproxy-Delta-Len"
    [<Literal>]
    let SumHeader = "X-Zproxy-Delta-Sum"
    [<Literal>]
    let ResetHeader = "X-Zproxy-Delta-Reset"

    [<Literal>]
    let DefaultMinKeepBytes = 1024
    [<Literal>]
    let DefaultMaxAnchorBytes = 16 * 1024 * 1024
    [<Literal>]
    let DefaultMaxEntries = 64
    [<Literal>]
    let DefaultMaxTotalBytes = 128L * 1024L * 1024L

    let private defaultTtl = TimeSpan.FromMinutes(5.0)

    let private deltaLogEnabled =
        String.Equals(Environment.GetEnvironmentVariable("ZPROXY_DELTA_LOG"), "1", StringComparison.Ordinal)

    let private computeSum (bytes: byte[]) =
        Convert.ToHexStringLower(SHA256.HashData(bytes))

    let private tryGetHeader (request: HttpRequestMessage) (name: string) =
        let mutable values: IEnumerable<string> = null
        if request.Headers.TryGetValues(name, &values) then
            values |> Seq.tryHead
        elif request.Content <> null && request.Content.Headers.TryGetValues(name, &values) then
            values |> Seq.tryHead
        else None

    let private isResetResponse (response: HttpResponseMessage) =
        if response.StatusCode <> HttpStatusCode.Conflict then false
        else
            let mutable values: IEnumerable<string> = null
            response.Headers.TryGetValues(ResetHeader, &values)
            && (values |> Seq.exists (fun v -> v = "1"))

    let private stripDeltaHeaders (request: HttpRequestMessage) =
        for name in [ SessionHeader; SeqHeader; BaseHeader; KeepHeader; LenHeader; SumHeader ] do
            request.Headers.Remove(name) |> ignore

    let private copyHeaders (source: HttpRequestMessage) (target: HttpRequestMessage) =
        for header in source.Headers do
            if not (header.Key.StartsWith("X-Zproxy-Delta-", StringComparison.OrdinalIgnoreCase)) then
                target.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore
        if source.Content <> null && target.Content <> null then
            for header in source.Content.Headers do
                if not (header.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                   && not (header.Key.StartsWith("X-Zproxy-Delta-", StringComparison.OrdinalIgnoreCase)) then
                    target.Content.Headers.TryAddWithoutValidation(header.Key, header.Value) |> ignore

    type private Anchor =
        { Key: string
          Bytes: byte[]
          Seq: int64
          Sum: string
          ExpiresAt: DateTimeOffset }

    /// Bounded LRU anchor store with TTL and zero-on-eviction.
    type AnchorStore(?maxEntries: int, ?maxAnchorBytes: int, ?maxTotalBytes: int64, ?ttl: TimeSpan, ?now: unit -> DateTimeOffset) =
        let capEntries = defaultArg maxEntries DefaultMaxEntries
        let capAnchorBytes = defaultArg maxAnchorBytes DefaultMaxAnchorBytes
        let capTotalBytes = defaultArg maxTotalBytes DefaultMaxTotalBytes
        let entryTtl = defaultArg ttl defaultTtl
        let clock = defaultArg now (fun () -> DateTimeOffset.UtcNow)
        let gate = obj ()
        let map = Dictionary<string, LinkedListNode<Anchor>>(StringComparer.Ordinal)
        let lru = LinkedList<Anchor>()
        let mutable totalBytes = 0L
        let mutable disposed = false

        let removeNode (node: LinkedListNode<Anchor>) =
            lru.Remove(node)
            map.Remove(node.Value.Key) |> ignore
            totalBytes <- totalBytes - int64 node.Value.Bytes.Length
            CryptographicOperations.ZeroMemory(node.Value.Bytes.AsSpan())

        let purgeExpired (ts: DateTimeOffset) =
            let mutable cur = lru.Last
            while cur <> null do
                let prev = cur.Previous
                if cur.Value.ExpiresAt <= ts then removeNode cur
                cur <- prev

        member _.MaxAnchorBytes = capAnchorBytes

        member _.TryGet(key: string) : (byte[] * int64 * string) option =
            lock gate (fun () ->
                if disposed then None
                else
                    let ts = clock ()
                    match map.TryGetValue(key) with
                    | false, _ -> None
                    | true, node ->
                        if node.Value.ExpiresAt <= ts then
                            removeNode node
                            None
                        else
                            lru.Remove(node)
                            lru.AddFirst(node)
                            // Return a snapshot copy so concurrent eviction cannot zero in-flight bytes.
                            let copy = Array.copy node.Value.Bytes
                            Some(copy, node.Value.Seq, node.Value.Sum))

        member _.Put(key: string, bytes: byte[], seq: int64, sum: string) =
            if bytes.Length <= capAnchorBytes then
                let stored = Array.copy bytes
                lock gate (fun () ->
                    if disposed then
                        CryptographicOperations.ZeroMemory(stored.AsSpan())
                    else
                        let ts = clock ()
                        purgeExpired ts
                        match map.TryGetValue(key) with
                        | true, existing -> removeNode existing
                        | false, _ -> ()
                        while lru.Count >= capEntries || (totalBytes + int64 stored.Length > capTotalBytes && lru.Count > 0) do
                            removeNode lru.Last
                        if int64 stored.Length <= capTotalBytes then
                            let anchor = { Key = key; Bytes = stored; Seq = seq; Sum = sum; ExpiresAt = ts + entryTtl }
                            let node = lru.AddFirst(anchor)
                            map[key] <- node
                            totalBytes <- totalBytes + int64 stored.Length
                        else
                            CryptographicOperations.ZeroMemory(stored.AsSpan()))

        member _.Remove(key: string) =
            lock gate (fun () ->
                match map.TryGetValue(key) with
                | true, node -> removeNode node
                | false, _ -> ())

        member _.Count = lock gate (fun () -> lru.Count)

        interface IDisposable with
            member _.Dispose() =
                lock gate (fun () ->
                    if not disposed then
                        disposed <- true
                        while lru.Count > 0 do
                            removeNode lru.Last)

    type private ConcatStream(prefix: byte[], prefixLen: int, tail: Stream) =
        inherit Stream()
        let mutable pos = 0
        override _.CanRead = true
        override _.CanSeek = false
        override _.CanWrite = false
        override _.Length = raise (NotSupportedException())
        override _.Position
            with get () = raise (NotSupportedException())
            and set _ = raise (NotSupportedException())
        override _.Flush() = ()
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Write(_, _, _) = raise (NotSupportedException())
        override _.Read(buffer, offset, count) =
            if pos < prefixLen then
                let take = min count (prefixLen - pos)
                Buffer.BlockCopy(prefix, pos, buffer, offset, take)
                pos <- pos + take
                take
            else tail.Read(buffer, offset, count)
        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) : ValueTask<int> =
            if pos < prefixLen then
                let take = min buffer.Length (prefixLen - pos)
                prefix.AsMemory(pos, take).CopyTo(buffer)
                pos <- pos + take
                ValueTask<int>(take)
            else tail.ReadAsync(buffer, ct)

    let private readBounded (content: HttpContent) (limit: int) (ct: CancellationToken) = task {
        let! stream = content.ReadAsStreamAsync(ct)
        use buffer = new MemoryStream()
        let chunk = Array.zeroCreate<byte> 16384
        let mutable overflow = false
        let mutable reading = true
        while reading do
            let maxRead = min chunk.Length (limit + 1 - int buffer.Length)
            if maxRead <= 0 then
                overflow <- true
                reading <- false
            else
                let! n = stream.ReadAsync(chunk.AsMemory(0, maxRead), ct)
                if n = 0 then reading <- false
                else
                    buffer.Write(chunk, 0, n)
                    if int buffer.Length > limit then
                        overflow <- true
                        reading <- false
        if overflow then
            return Choice2Of2(new ConcatStream(buffer.GetBuffer(), int buffer.Length, stream) :> Stream)
        else
            return Choice1Of2(buffer.ToArray())
    }

    let private buildRequest (template: HttpRequestMessage) (body: byte[]) (offset: int) (count: int)
                             (sessionId: string) (seq: int64) (baseRef: string option) (keep: int) (fullLen: int) (sum: string) =
        let clone = new HttpRequestMessage(template.Method, template.RequestUri)
        clone.Version <- template.Version
        clone.Content <- new ByteArrayContent(body, offset, count)
        copyHeaders template clone
        clone.Headers.TryAddWithoutValidation(SessionHeader, sessionId) |> ignore
        clone.Headers.TryAddWithoutValidation(SeqHeader, string seq) |> ignore
        baseRef |> Option.iter (fun b -> clone.Headers.TryAddWithoutValidation(BaseHeader, b) |> ignore)
        clone.Headers.TryAddWithoutValidation(KeepHeader, string keep) |> ignore
        clone.Headers.TryAddWithoutValidation(LenHeader, string fullLen) |> ignore
        clone.Headers.TryAddWithoutValidation(SumHeader, sum) |> ignore
        clone

    /// Client-side delta wrapper: sends byte-prefix tail when common prefix >= minKeepBytes,
    /// transparently resending full body once if server replies 409 X-Zproxy-Delta-Reset: 1.
    let wrapClient (store: AnchorStore) (minKeepBytes: int)
                   (sendOnce: HttpRequestMessage -> CancellationToken -> Task<Contracts.RemoteReply>)
                   (request: HttpRequestMessage) (ct: CancellationToken) : Task<Contracts.RemoteReply> = task {
        if request.Content = null then
            return! sendOnce request ct
        else
            match tryGetHeader request "x-session-id" with
            | None -> return! sendOnce request ct
            | Some sid when String.IsNullOrWhiteSpace(sid) || sid.Length > 256 ->
                return! sendOnce request ct
            | Some sessionId ->
                let! readResult = readBounded request.Content store.MaxAnchorBytes ct
                match readResult with
                | Choice2Of2 combinedStream ->
                    use passReq = new HttpRequestMessage(request.Method, request.RequestUri)
                    passReq.Version <- request.Version
                    passReq.Content <- new StreamContent(combinedStream)
                    copyHeaders request passReq
                    return! sendOnce passReq ct
                | Choice1Of2 fullBody ->
                    let sum = computeSum fullBody
                    let anchorOpt = store.TryGet(sessionId)
                    let keep, seq, baseRef =
                        match anchorOpt with
                        | Some (prevBytes, prevSeq, prevSum) ->
                            try
                                let prefix = fullBody.AsSpan().CommonPrefixLength(prevBytes.AsSpan())
                                if prefix >= minKeepBytes then
                                    prefix, prevSeq + 1L, Some(sprintf "%d:%s" prevSeq prevSum)
                                else
                                    0, prevSeq + 1L, None
                            finally
                                CryptographicOperations.ZeroMemory(prevBytes.AsSpan())
                        | None -> 0, 1L, None
                    let tailLen = fullBody.Length - keep
                    if deltaLogEnabled then
                        eprintfn "zproxy-delta client session=%s seq=%d keep=%d tail=%d full=%d" sessionId seq keep tailLen fullBody.Length
                    use firstReq = buildRequest request fullBody keep tailLen sessionId seq baseRef keep fullBody.Length sum
                    let! firstReply = sendOnce firstReq ct
                    if isResetResponse firstReply.Response then
                        firstReply.Response.Dispose()
                        store.Remove(sessionId)
                        if deltaLogEnabled then
                            eprintfn "zproxy-delta client_reset_retry session=%s full=%d" sessionId fullBody.Length
                        use retryReq = buildRequest request fullBody 0 fullBody.Length sessionId 1L None 0 fullBody.Length sum
                        let! retryReply = sendOnce retryReq ct
                        if not (isResetResponse retryReply.Response) then
                            store.Put(sessionId, fullBody, 1L, sum)
                        return retryReply
                    else
                        store.Put(sessionId, fullBody, seq, sum)
                        return firstReply
    }

    let private resetReply () : Contracts.RemoteReply =
        let response = new HttpResponseMessage(HttpStatusCode.Conflict)
        response.Headers.TryAddWithoutValidation(ResetHeader, "1") |> ignore
        response.Content <- new ByteArrayContent(Array.empty)
        { Response = response; Metadata = Contracts.identity(Guid.NewGuid().ToString("N"), false) }

    let private tryParseInt (s: string option) =
        match s with
        | Some v -> match Int32.TryParse(v) with true, n -> Some n | _ -> None
        | None -> None

    let private tryParseInt64 (s: string option) =
        match s with
        | Some v -> match Int64.TryParse(v) with true, n -> Some n | _ -> None
        | None -> None

    /// Server-side delta reconstruction: pure byte memcpy + SHA-256 verification.
    /// Returns 409 X-Zproxy-Delta-Reset: 1 before touching downstream on any anchor/checksum mismatch.
    let wrapServer (store: AnchorStore) (next: RemoteHandler) : RemoteHandler =
        fun identity request ct -> task {
            match tryGetHeader request SessionHeader with
            | None -> return! next identity request ct
            | Some sessionId ->
                let seqOpt = tryParseInt64 (tryGetHeader request SeqHeader)
                let keepOpt = tryParseInt (tryGetHeader request KeepHeader)
                let lenOpt = tryParseInt (tryGetHeader request LenHeader)
                let sumOpt = tryGetHeader request SumHeader
                let baseOpt = tryGetHeader request BaseHeader
                stripDeltaHeaders request
                match seqOpt, keepOpt, lenOpt, sumOpt with
                | Some seq, Some keep, Some fullLen, Some expectedSum
                    when not (String.IsNullOrWhiteSpace(sessionId))
                         && sessionId.Length <= 256
                         && keep >= 0 && fullLen >= 0
                         && keep <= fullLen
                         && fullLen <= store.MaxAnchorBytes ->
                    let! tailBytes =
                        if request.Content = null then Task.FromResult(Array.empty<byte>)
                        else request.Content.ReadAsByteArrayAsync(ct)
                    let storeKey = identity.Id + " " + sessionId
                    if keep = 0 then
                        if tailBytes.Length <> fullLen || computeSum tailBytes <> expectedSum then
                            return resetReply ()
                        else
                            store.Put(storeKey, tailBytes, seq, expectedSum)
                            if deltaLogEnabled then
                                eprintfn "zproxy-delta server_anchor user=%s session=%s seq=%d full=%d" identity.Id sessionId seq fullLen
                            use rebuilt = new HttpRequestMessage(request.Method, request.RequestUri)
                            rebuilt.Version <- request.Version
                            rebuilt.Content <- new ByteArrayContent(tailBytes)
                            copyHeaders request rebuilt
                            return! next identity rebuilt ct
                    else
                        if keep + tailBytes.Length <> fullLen then
                            return resetReply ()
                        else
                            match store.TryGet(storeKey), baseOpt with
                            | Some (prevBytes, prevSeq, prevSum), Some expectedBase ->
                                let mutable valid = false
                                let full = Array.zeroCreate<byte> fullLen
                                try
                                    let actualBase = sprintf "%d:%s" prevSeq prevSum
                                    if actualBase = expectedBase && keep <= prevBytes.Length then
                                        Buffer.BlockCopy(prevBytes, 0, full, 0, keep)
                                        Buffer.BlockCopy(tailBytes, 0, full, keep, tailBytes.Length)
                                        if computeSum full = expectedSum then
                                            valid <- true
                                finally
                                    CryptographicOperations.ZeroMemory(prevBytes.AsSpan())
                                if not valid then
                                    CryptographicOperations.ZeroMemory(full.AsSpan())
                                    return resetReply ()
                                else
                                    store.Put(storeKey, full, seq, expectedSum)
                                    if deltaLogEnabled then
                                        eprintfn "zproxy-delta server_hit user=%s session=%s seq=%d keep=%d tail=%d full=%d" identity.Id sessionId seq keep tailBytes.Length fullLen
                                    use rebuilt = new HttpRequestMessage(request.Method, request.RequestUri)
                                    rebuilt.Version <- request.Version
                                    rebuilt.Content <- new ByteArrayContent(full)
                                    copyHeaders request rebuilt
                                    return! next identity rebuilt ct
                            | Some (prevBytes, _, _), None ->
                                CryptographicOperations.ZeroMemory(prevBytes.AsSpan())
                                return resetReply ()
                            | None, _ ->
                                return resetReply ()
                | _ ->
                    return resetReply ()
        }
