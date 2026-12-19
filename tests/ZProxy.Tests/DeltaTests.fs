namespace ZProxy.Tests

open System
open System.Collections.Generic
open System.IO
open System.Net
open System.Net.Http
open System.Text
open System.Threading
open System.Threading.Tasks
open Xunit
open ZProxy

module DeltaTests =
    let private mkIdentity id =
        ({ Id = id; Nickname = "user-" + id }: Users.Identity)

    let private mkReq (sessionId: string option) (body: string) =
        let req = new HttpRequestMessage(HttpMethod.Post, "http://zproxy.invalid/v1/chat/completions")
        req.Content <- new StringContent(body, Encoding.UTF8, "application/json")
        sessionId |> Option.iter (fun sid -> req.Headers.TryAddWithoutValidation("x-session-id", sid) |> ignore)
        req

    let private okReply (echo: string) : Contracts.RemoteReply =
        let resp = new HttpResponseMessage(HttpStatusCode.OK)
        resp.Content <- new StringContent(echo, Encoding.UTF8, "application/json")
        { Response = resp; Metadata = Contracts.identity("id", false) }

    [<Fact>]
    let ``delta hit sends only tail bytes and reconstructs exact body while stripping internal headers`` () = task {
        use clientStore = new Delta.AnchorStore()
        use serverStore = new Delta.AnchorStore()
        let wireLengths = ResizeArray<int>()
        let receivedBodies = ResizeArray<string>()
        let sawDeltaHeader = ref false

        let downstream: RemoteHandler = fun _ req ct -> task {
            for h in req.Headers do
                if h.Key.StartsWith("X-Zproxy-Delta-", StringComparison.OrdinalIgnoreCase) then
                    sawDeltaHeader.Value <- true
            let! text = req.Content.ReadAsStringAsync(ct)
            receivedBodies.Add(text)
            return okReply text
        }
        let serverHandler = Delta.wrapServer serverStore downstream
        let identity = mkIdentity "u1"
        let sendOnce (req: HttpRequestMessage) (ct: CancellationToken) = task {
            let! bytes = req.Content.ReadAsByteArrayAsync(ct)
            wireLengths.Add(bytes.Length)
            use wireReq = new HttpRequestMessage(req.Method, req.RequestUri)
            wireReq.Content <- new ByteArrayContent(bytes)
            for h in req.Headers do wireReq.Headers.TryAddWithoutValidation(h.Key, h.Value) |> ignore
            for h in req.Content.Headers do
                if not (h.Key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase)) then
                    wireReq.Content.Headers.TryAddWithoutValidation(h.Key, h.Value) |> ignore
            return! serverHandler identity wireReq ct
        }

        let sharedPrefix = String('A', 4096)
        let body1 = sharedPrefix + "|turn1"
        let body2 = sharedPrefix + "|turn1|turn2-extra"

        use req1 = mkReq (Some "sess-1") body1
        let! r1 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req1 CancellationToken.None
        use _ = r1.Response
        Assert.Equal(HttpStatusCode.OK, r1.Response.StatusCode)

        use req2 = mkReq (Some "sess-1") body2
        let! r2 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req2 CancellationToken.None
        use _ = r2.Response
        Assert.Equal(HttpStatusCode.OK, r2.Response.StatusCode)

        Assert.False(sawDeltaHeader.Value)
        Assert.Equal<string list>([ body1; body2 ], Seq.toList receivedBodies)
        Assert.Equal(body1.Length, wireLengths[0])
        Assert.Equal("|turn2-extra".Length, wireLengths[1])
    }

    [<Fact>]
    let ``prefix shrink still delta-encodes and reconstructs exact body`` () = task {
        use clientStore = new Delta.AnchorStore()
        use serverStore = new Delta.AnchorStore()
        let wireLengths = ResizeArray<int>()
        let receivedBodies = ResizeArray<string>()
        let downstream: RemoteHandler = fun _ req ct -> task {
            let! text = req.Content.ReadAsStringAsync(ct)
            receivedBodies.Add(text)
            return okReply "ok"
        }
        let serverHandler = Delta.wrapServer serverStore downstream
        let identity = mkIdentity "u1"
        let sendOnce (req: HttpRequestMessage) (ct: CancellationToken) = task {
            let! bytes = req.Content.ReadAsByteArrayAsync(ct)
            wireLengths.Add(bytes.Length)
            use wireReq = new HttpRequestMessage(req.Method, req.RequestUri)
            wireReq.Content <- new ByteArrayContent(bytes)
            for h in req.Headers do wireReq.Headers.TryAddWithoutValidation(h.Key, h.Value) |> ignore
            return! serverHandler identity wireReq ct
        }

        let p = String('B', 2048)
        let b1 = p + String('C', 2048) + "end1"
        let b2 = p + "short-branch"

        use req1 = mkReq (Some "sess-shrink") b1
        let! r1 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req1 CancellationToken.None
        use _ = r1.Response

        use req2 = mkReq (Some "sess-shrink") b2
        let! r2 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req2 CancellationToken.None
        use _ = r2.Response

        Assert.Equal<string list>([ b1; b2 ], Seq.toList receivedBodies)
        Assert.Equal("short-branch".Length, wireLengths[1])
    }

    [<Fact>]
    let ``server anchor eviction triggers 409 reset and transparent client full resend`` () = task {
        use clientStore = new Delta.AnchorStore()
        use serverStore = new Delta.AnchorStore()
        let mutable downstreamCalls = 0
        let mutable wireCalls = 0
        let receivedBodies = ResizeArray<string>()
        let downstream: RemoteHandler = fun _ req ct -> task {
            downstreamCalls <- downstreamCalls + 1
            let! text = req.Content.ReadAsStringAsync(ct)
            receivedBodies.Add(text)
            return okReply "ok"
        }
        let serverHandler = Delta.wrapServer serverStore downstream
        let identity = mkIdentity "u1"
        let sendOnce (req: HttpRequestMessage) (ct: CancellationToken) = task {
            wireCalls <- wireCalls + 1
            let! bytes = req.Content.ReadAsByteArrayAsync(ct)
            use wireReq = new HttpRequestMessage(req.Method, req.RequestUri)
            wireReq.Content <- new ByteArrayContent(bytes)
            for h in req.Headers do wireReq.Headers.TryAddWithoutValidation(h.Key, h.Value) |> ignore
            return! serverHandler identity wireReq ct
        }

        let prefix = String('D', 3000)
        let b1 = prefix + "one"
        let b2 = prefix + "one-two"

        use req1 = mkReq (Some "sess-evict") b1
        let! r1 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req1 CancellationToken.None
        use _ = r1.Response

        // Simulate CDG0 restart / eviction of server anchor.
        serverStore.Remove("u1\u0000sess-evict")

        use req2 = mkReq (Some "sess-evict") b2
        let! r2 = Delta.wrapClient clientStore Delta.DefaultMinKeepBytes sendOnce req2 CancellationToken.None
        use _ = r2.Response

        Assert.Equal(HttpStatusCode.OK, r2.Response.StatusCode)
        Assert.Equal(2, downstreamCalls)
        Assert.Equal(3, wireCalls) // turn1 + turn2 delta(409) + turn2 full retry(200)
        Assert.Equal<string list>([ b1; b2 ], Seq.toList receivedBodies)
    }

    [<Fact>]
    let ``checksum mismatch returns 409 reset before touching downstream`` () = task {
        use serverStore = new Delta.AnchorStore()
        let mutable downstreamCalls = 0
        let downstream: RemoteHandler = fun _ _ _ -> task {
            downstreamCalls <- downstreamCalls + 1
            return okReply "ok"
        }
        let serverHandler = Delta.wrapServer serverStore downstream
        let identity = mkIdentity "u1"
        use req = mkReq (Some "sess-bad") "payload"
        req.Headers.TryAddWithoutValidation(Delta.SessionHeader, "sess-bad") |> ignore
        req.Headers.TryAddWithoutValidation(Delta.SeqHeader, "1") |> ignore
        req.Headers.TryAddWithoutValidation(Delta.KeepHeader, "0") |> ignore
        req.Headers.TryAddWithoutValidation(Delta.LenHeader, "7") |> ignore
        req.Headers.TryAddWithoutValidation(Delta.SumHeader, "0000000000000000000000000000000000000000000000000000000000000000") |> ignore
        let! reply = serverHandler identity req CancellationToken.None
        use _ = reply.Response
        Assert.Equal(HttpStatusCode.Conflict, reply.Response.StatusCode)
        Assert.Equal(0, downstreamCalls)
        let mutable vals: IEnumerable<string> = null
        Assert.True(reply.Response.Headers.TryGetValues(Delta.ResetHeader, &vals))
        Assert.Contains("1", vals)
    }

    [<Fact>]
    let ``users sharing the same session id stay isolated on server`` () = task {
        use clientA = new Delta.AnchorStore()
        use clientB = new Delta.AnchorStore()
        use serverStore = new Delta.AnchorStore()
        let received = ResizeArray<string * string>()
        let downstream: RemoteHandler = fun id req ct -> task {
            let! text = req.Content.ReadAsStringAsync(ct)
            received.Add(id.Id, text)
            return okReply "ok"
        }
        let serverHandler = Delta.wrapServer serverStore downstream
        let sendAs id (req: HttpRequestMessage) (ct: CancellationToken) = task {
            let! bytes = req.Content.ReadAsByteArrayAsync(ct)
            use wireReq = new HttpRequestMessage(req.Method, req.RequestUri)
            wireReq.Content <- new ByteArrayContent(bytes)
            for h in req.Headers do wireReq.Headers.TryAddWithoutValidation(h.Key, h.Value) |> ignore
            return! serverHandler id wireReq ct
        }

        let idA = mkIdentity "user-a"
        let idB = mkIdentity "user-b"
        let pA = String('X', 2048)
        let pB = String('Y', 2048)

        use reqA1 = mkReq (Some "shared-sid") (pA + "1")
        let! rA1 = Delta.wrapClient clientA Delta.DefaultMinKeepBytes (sendAs idA) reqA1 CancellationToken.None
        use _ = rA1.Response

        use reqB1 = mkReq (Some "shared-sid") (pB + "1")
        let! rB1 = Delta.wrapClient clientB Delta.DefaultMinKeepBytes (sendAs idB) reqB1 CancellationToken.None
        use _ = rB1.Response

        use reqA2 = mkReq (Some "shared-sid") (pA + "12")
        let! rA2 = Delta.wrapClient clientA Delta.DefaultMinKeepBytes (sendAs idA) reqA2 CancellationToken.None
        use _ = rA2.Response

        use reqB2 = mkReq (Some "shared-sid") (pB + "12")
        let! rB2 = Delta.wrapClient clientB Delta.DefaultMinKeepBytes (sendAs idB) reqB2 CancellationToken.None
        use _ = rB2.Response

        Assert.Equal<(string * string) list>([ ("user-a", pA + "1"); ("user-b", pB + "1"); ("user-a", pA + "12"); ("user-b", pB + "12") ], Seq.toList received)
    }

    [<Fact>]
    let ``requests without x-session-id pass through untouched and LRU/TTL bounds evict cleanly`` () = task {
        let mutable now = DateTimeOffset(2026, 12, 19, 1, 0, 0, TimeSpan.Zero)
        use store = new Delta.AnchorStore(maxEntries = 2, ttl = TimeSpan.FromSeconds(10.0), now = fun () -> now)
        store.Put("k1", Encoding.UTF8.GetBytes("abc"), 1L, "s1")
        store.Put("k2", Encoding.UTF8.GetBytes("def"), 1L, "s2")
        store.Put("k3", Encoding.UTF8.GetBytes("ghi"), 1L, "s3")
        Assert.Equal(2, store.Count)
        Assert.True(store.TryGet("k1").IsNone)
        Assert.True(store.TryGet("k3").IsSome)

        now <- now.AddSeconds(11.0)
        Assert.True(store.TryGet("k3").IsNone)

        let mutable sawNoDelta = false
        let sendOnce (req: HttpRequestMessage) (ct: CancellationToken) = task {
            sawNoDelta <- not (req.Headers.Contains(Delta.SessionHeader))
            return okReply "plain"
        }
        use req = mkReq None "no-session-body"
        let! reply = Delta.wrapClient store Delta.DefaultMinKeepBytes sendOnce req CancellationToken.None
        use _ = reply.Response
        Assert.True(sawNoDelta)
    }

    [<Fact>]
    let ``full Client-Server tunnel roundtrip with 2-turn delta succeeds`` () = task {
        use cts = new CancellationTokenSource(TimeSpan.FromSeconds(20.0))
        let ct = cts.Token
        let dir = Path.Combine(Path.GetTempPath(), "zproxy-delta-e2e-" + Guid.NewGuid().ToString("N"))
        Directory.CreateDirectory(dir) |> ignore
        try
            let userUuid =
                use users = new Users.Store(dir)
                let created = users.Create("delta-tester")
                created.Uuid
            let freePort () =
                use l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0)
                l.Start()
                (l.LocalEndpoint :?> IPEndPoint).Port
            let serverPort = freePort ()
            let webPort = freePort ()
            let clientPort = freePort ()

            let receivedBodies = ResizeArray<string>()
            let handler: RemoteHandler = fun _ req token -> task {
                let! text = req.Content.ReadAsStringAsync(token)
                receivedBodies.Add(text)
                let resp = new HttpResponseMessage(HttpStatusCode.OK)
                resp.Content <- new StringContent(text, Encoding.UTF8, "application/json")
                return ({ Response = resp; Metadata = Contracts.identity("ok", false) }: Contracts.RemoteReply)
            }
            let serverOpts: Options.ServerOptions =
                { Listen = IPEndPoint(IPAddress.Loopback, serverPort)
                  WebListen = IPEndPoint(IPAddress.Loopback, webPort)
                  Gateway = None
                  GatewayToken = None
                  DataDirectory = dir
                  AdminPassword = "test-admin-password"
                  Limits = Options.defaults
                  HandshakeTimeout = TimeSpan.FromSeconds(5.0)
                  MaxTunnels = 8
                  MaxUserTunnels = 4
                  Omp = None }
            let clientOpts: Options.ClientOptions =
                { Listen = IPEndPoint(IPAddress.Loopback, clientPort)
                  Server = Uri($"http://127.0.0.1:{serverPort}")
                  UserUuid = userUuid
                  Limits = Options.defaults
                  ConnectTimeout = TimeSpan.FromSeconds(5.0)
                  Omp = None }

            let serverTask = Server.runWithHandler serverOpts handler ct
            let clientTask = Client.runWithDecoders clientOpts [] [] ct
            do! Task.Delay(300, ct)

            use http = new HttpClient()
            let pad = String('Z', 2048)
            for turn in [ 1; 2 ] do
                let payload = pad + sprintf "|turn=%d" turn
                use req = new HttpRequestMessage(HttpMethod.Post, $"http://127.0.0.1:{clientPort}/v1/chat/completions")
                req.Headers.TryAddWithoutValidation("x-session-id", "e2e-delta-sid") |> ignore
                req.Content <- new StringContent(payload, Encoding.UTF8, "application/json")
                use! resp = http.SendAsync(req, ct)
                let! body = resp.Content.ReadAsStringAsync(ct)
                Assert.Equal(HttpStatusCode.OK, resp.StatusCode)
                Assert.Equal(payload, body)

            Assert.Equal(2, receivedBodies.Count)
            cts.Cancel()
            try let! _ = Task.WhenAll(serverTask, clientTask) in () with _ -> ()
        finally
            try Directory.Delete(dir, true) with _ -> ()
    }
