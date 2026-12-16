namespace ZProxy.Tests

open System
open System.IO
open System.Text
open System.Text.Json
open System.Net
open System.Net.Http
open System.Threading
open System.Threading.Tasks
open Xunit
open ZProxy

module PluginTests =
    type private TrackedContent() =
        inherit ByteArrayContent("raw provider bytes"B)
        let mutable closed = false
        member _.Closed = closed
        override this.Dispose(disposing) =
            closed <- true
            base.Dispose(disposing)

    let private reply metadata =
        let content = new TrackedContent()
        let response = new HttpResponseMessage(HttpStatusCode.OK, Content = content)
        ({ Response = response; Metadata = metadata }: Contracts.RemoteReply), content

    [<Fact>]
    let ``OMP IPC preserves empty upstream errors without relaxing nonempty framing`` () =
        let head status fields : HttpWire.Head =
            { StartLine = status; Headers = fields }
        let status = "HTTP/1.1 503 Service Unavailable"
        Assert.Equal((503, false), OmpWorker.responseFraming (head status [ "Content-Length", "0" ]))
        Assert.Equal((503, true), OmpWorker.responseFraming (head status [ "Transfer-Encoding", "Chunked" ]))
        for fields in [ []; [ "Content-Length", "1" ]; [ "Content-Length", "0"; "Content-Length", "0" ]
                        [ "Transfer-Encoding", "chunked"; "Content-Length", "0" ]; [ "Transfer-Encoding", "gzip" ] ] do
            Assert.Throws<InvalidDataException>(fun () -> OmpWorker.responseFraming (head status fields) |> ignore) |> ignore
        Assert.Throws<InvalidDataException>(fun () ->
            OmpWorker.responseFraming (head "HTTP/1.1 101 Switching Protocols" [ "Content-Length", "0" ]) |> ignore) |> ignore

    [<Fact>]
    let portableForgeActivatesLocalWorkerWithoutVenv () = task {
        let directory = Path.Combine(Path.GetTempPath(), "zproxy-forge-prepared-" + Guid.NewGuid().ToString("N"))
        let options: Options.OmpOptions = { Directory = directory; Bun = ""; Config = None; ReasoningOrder = false }
        let add parts =
            let path = Path.Combine(Array.append [| directory |] parts)
            Directory.CreateDirectory(Path.GetDirectoryName(path)) |> ignore
            File.WriteAllText(path, "")
        try
            use local = new OmpWorker.Worker(options, "local")
            use remote = new OmpWorker.Worker(options, "remote")
            Assert.False(local.ForgePrepared)
            add [| "forge"; "site-packages"; "forge"; "__init__.py" |]
            Assert.False(local.ForgePrepared)
            add [| "forge-bridge"; "bootstrap.py" |]
            Assert.True(local.ForgePrepared)
            Assert.False(remote.ForgePrepared)
        finally
            if Directory.Exists(directory) then Directory.Delete(directory, true)
    }

    [<Theory>]
    [<InlineData("{\"model\":\"MuSe-CoDe/model\",\"tools\":[{}]}", true)>]
    [<InlineData("{\"model\":\"muse-code/\",\"tools\":[{}]}", false)>]
    [<InlineData("{\"model\":\"fixture/model\",\"tools\":[{}]}", false)>]
    [<InlineData("{\"model\":\"muse-code/model\",\"tools\":[]}", false)>]
    [<InlineData("{\"model\":\"muse-code/model\",\"tools\":[{}],\"tool_choice\":\"none\"}", false)>]
    [<InlineData("[]", false)>]
    let ``Forge eligibility requires a muse model and enabled tools`` json expected =
        use document = JsonDocument.Parse(json: string)
        Assert.Equal(expected, Omp.forgeEligible document.RootElement)

    [<Fact>]
    let ``OpenAI responses stream without a semantic decoder`` () = task {
        use request = new HttpRequestMessage(HttpMethod.Post, Contracts.logicalUri "/v1/completions")
        let raw, content = reply (Contracts.identity("request-1", false))
        use! response = Plugins.decode [] request raw CancellationToken.None
        Assert.Same(raw.Response, response)
        Assert.False(content.Closed)
        let! text = response.Content.ReadAsStringAsync()
        Assert.Equal("raw provider bytes", text)
    }

    [<Fact>]
    let ``Decoder receives the typed metadata and original request`` () = task {
        use request = new HttpRequestMessage(HttpMethod.Post, Contracts.logicalUri "/v1/chat/completions")
        let metadata = { Contracts.identity("request-2", true) with Decoder = "omp-test"; ModelAlias = "public-model" }
        let raw, content = reply metadata
        use stop = new CancellationTokenSource()
        let decoder =
            { new IResponseDecoder with
                member _.Id = "omp-test"
                member _.Version = 1
                member _.Decode(input, info, response, ct) =
                    Assert.Same(request, input)
                    Assert.Equal(metadata, info)
                    Assert.Equal(stop.Token, ct)
                    Assert.Same(raw.Response, response)
                    response.Dispose()
                    Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK, Content = new StringContent("decoded"))) }
        use! response = Plugins.decode [ decoder ] request raw stop.Token
        Assert.True(content.Closed)
        let! text = response.Content.ReadAsStringAsync()
        Assert.Equal("decoded", text)
    }

    [<Theory>]
    [<InlineData("missing", 1)>]
    [<InlineData("omp-test", 2)>]
    [<InlineData("openai-completions", 2)>]
    let ``Unavailable decoders fail before raw provider data reaches the application`` name version = task {
        use request = new HttpRequestMessage(HttpMethod.Post, Contracts.logicalUri "/v1/chat/completions")
        let metadata = { Contracts.identity("request-3", true) with Decoder = name; Version = version }
        let raw, content = reply metadata
        let decoder =
            { new IResponseDecoder with
                member _.Id = "omp-test"
                member _.Version = 1
                member _.Decode(_, _, _, _) = failwith "This decoder must not run." }
        let! _ = Assert.ThrowsAsync<InvalidDataException>(fun () -> Plugins.decode [ decoder ] request raw CancellationToken.None :> Task)
        Assert.True(content.Closed)
    }

    [<Fact>]
    let ``Local worker forwards trace but isolates unrelated environment`` () = task {
        if OperatingSystem.IsLinux() then
            let root = Path.GetFullPath(Path.Combine(__SOURCE_DIRECTORY__, "../.."))
            let bundle = Path.Combine(root, "plugins/omp")
            let bun = Path.Combine(bundle, "bin/bun")
            let directory = Path.Combine(Path.GetTempPath(), "zproxy-worker-test-" + Guid.NewGuid().ToString("N"))
            Directory.CreateDirectory(directory) |> ignore
            let marker = Path.Combine(directory, "environment.json")
            let localModule = Uri(Path.Combine(bundle, "local.mjs")).AbsoluteUri
            let script = String.concat "\n" [
                "import { writeFileSync, appendFileSync } from 'node:fs';"
                "import { startLocal } from " + JsonSerializer.Serialize(localModule) + ";"
                "const marker = " + JsonSerializer.Serialize(marker) + ";"
                "const stderr = process.stderr.write.bind(process.stderr);"
                "process.stderr.write = (chunk, ...args) => { appendFileSync(marker + '.log', chunk); return stderr(chunk, ...args); };"
                "writeFileSync(marker, JSON.stringify({ trace: process.env.ZPROXY_OMP_TRACE, traceDir: process.env.ZPROXY_OMP_TRACE_DIR, secret: process.env.ZPROXY_TEST_SECRET ?? null }));"
                "await startLocal(process.argv[process.argv.indexOf('--socket') + 1], { onShutdown: () => process.exit(0) });"
                "console.log('READY');"
            ]
            File.WriteAllText(Path.Combine(directory, "local.mjs"), script)
            let previousTrace = Environment.GetEnvironmentVariable("ZPROXY_OMP_TRACE")
            let previousTraceDir = Environment.GetEnvironmentVariable("ZPROXY_OMP_TRACE_DIR")
            Environment.SetEnvironmentVariable("ZPROXY_OMP_TRACE_DIR", Path.Combine(directory, "traces"))
            let previousSecret = Environment.GetEnvironmentVariable("ZPROXY_TEST_SECRET")
            Environment.SetEnvironmentVariable("ZPROXY_OMP_TRACE", "1")
            Environment.SetEnvironmentVariable("ZPROXY_TEST_SECRET", "private-fixture")
            let worker = new OmpWorker.Worker({ Directory = directory; Bun = bun; Config = None; ReasoningOrder = false }, "local")
            try
                use deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
                do! worker.StartAsync(deadline.Token)
                use env = JsonDocument.Parse(File.ReadAllText(marker))
                Assert.Equal("1", env.RootElement.GetProperty("trace").GetString())
                Assert.Equal(Path.Combine(directory, "traces"), env.RootElement.GetProperty("traceDir").GetString())
                Assert.Equal(JsonValueKind.Null, env.RootElement.GetProperty("secret").ValueKind)
                let request = Encoding.UTF8.GetBytes("""{"model":"fixture","messages":[{"role":"user","content":"hello"}]}""")
                let recipe = """{"api":"openai-completions","provider":"fixture","id":"fixture","reasoning":false,"input":["text"],"compat":{}}"""
                let envelope = JsonSerializer.SerializeToUtf8Bytes({| version = 1; path = "/v1/chat/completions"; requestBytes = request.Length; metadata = {| decoder = "omp-response"; version = 2; recipe = recipe |}; status = 200; headers = [| [| "content-type"; "text/event-stream" |] |] |})
                let prefix = Array.zeroCreate<byte> 4
                System.Buffers.Binary.BinaryPrimitives.WriteInt32BigEndian(prefix, envelope.Length)
                let wire = Encoding.UTF8.GetBytes("data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"}}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
                let! response, _ = worker.SendAsync("/decode", [], (fun stream ct -> task {
                    do! stream.WriteAsync(prefix.AsMemory(), ct)
                    do! stream.WriteAsync(envelope.AsMemory(), ct)
                    do! stream.WriteAsync(request.AsMemory(), ct)
                    do! stream.WriteAsync(wire.AsMemory(), ct)
                }), deadline.Token)
                use response = response
                let! text = response.Content.ReadAsStringAsync(deadline.Token)
                Assert.Contains("hello", text)
                Assert.Contains("zproxy-omp trace ", File.ReadAllText(marker + ".log"))
            finally
                (worker :> IAsyncDisposable).DisposeAsync().AsTask().GetAwaiter().GetResult()
                Environment.SetEnvironmentVariable("ZPROXY_OMP_TRACE", previousTrace)
                Environment.SetEnvironmentVariable("ZPROXY_OMP_TRACE_DIR", previousTraceDir)
                Environment.SetEnvironmentVariable("ZPROXY_TEST_SECRET", previousSecret)
                Directory.Delete(directory, true)
    }

    [<Fact>]
    let ``Decoder failure closes the raw response`` () = task {
        use request = new HttpRequestMessage(HttpMethod.Post, Contracts.logicalUri "/v1/completions")
        let raw, content = reply { Contracts.identity("request-4", false) with Decoder = "omp-test" }
        let decoder =
            { new IResponseDecoder with
                member _.Id = "omp-test"
                member _.Version = 1
                member _.Decode(_, _, _, _) = Task.FromException<HttpResponseMessage>(InvalidDataException("Invalid provider response.")) }
        let! _ = Assert.ThrowsAsync<InvalidDataException>(fun () -> Plugins.decode [ decoder ] request raw CancellationToken.None :> Task)
        Assert.True(content.Closed)
    }
