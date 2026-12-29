namespace ZProxy.Tests

open System
open System.IO
open System.Security.Cryptography
open System.Text
open System.Threading
open System.Threading.Channels
open System.Threading.Tasks
open Tbt.Carrier
open Xunit
open ZProxy

module VideoWireTests =

    type private PairStream(incoming: Channel<byte[]>, outgoing: Channel<byte[]>, ?capture: MemoryStream) =
        inherit Stream()
        let mutable buffered = Array.empty<byte>
        let mutable offset = 0
        let mutable disposed = 0
        override _.CanRead = true
        override _.CanWrite = true
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Flush() = ()
        override _.FlushAsync(_) = Task.CompletedTask
        override this.Read(b, o, c) = this.ReadAsync(Memory(b, o, c), CancellationToken.None).AsTask().GetAwaiter().GetResult()
        override _.ReadAsync(buffer: Memory<byte>, token: CancellationToken) =
            ValueTask<int>(task {
                if buffer.Length = 0 then return 0
                else
                    let mutable eof = false
                    while offset = buffered.Length && not eof do
                        let! hasMore = incoming.Reader.WaitToReadAsync(token)
                        if not hasMore then eof <- true
                        else
                            let mutable chunk = Array.empty<byte>
                            if incoming.Reader.TryRead(&chunk) then
                                buffered <- chunk
                                offset <- 0
                    if eof then return 0
                    else
                        let take = min buffer.Length (buffered.Length - offset)
                        buffered.AsMemory(offset, take).CopyTo(buffer)
                        offset <- offset + take
                        return take
            })
        override this.Write(b, o, c) = this.WriteAsync(ReadOnlyMemory(b, o, c), CancellationToken.None).AsTask().GetAwaiter().GetResult()
        override _.WriteAsync(buffer: ReadOnlyMemory<byte>, token: CancellationToken) =
            ValueTask(task {
                if buffer.Length > 0 then
                    let copy = buffer.ToArray()
                    match capture with
                    | Some ms -> lock ms (fun () -> ms.Write(copy, 0, copy.Length))
                    | None -> ()
                    do! outgoing.Writer.WriteAsync(copy, token)
            })
        override _.Dispose(disposing) =
            if disposing && Interlocked.Exchange(&disposed, 1) = 0 then
                incoming.Writer.TryComplete() |> ignore
                outgoing.Writer.TryComplete() |> ignore
            base.Dispose(disposing)
        static member Pair(?clientCapture: MemoryStream, ?serverCapture: MemoryStream, ?capacity: int) =
            let opts = BoundedChannelOptions(defaultArg capacity 8, SingleReader = true, SingleWriter = true)
            let a = Channel.CreateBounded<byte[]>(opts)
            let b = Channel.CreateBounded<byte[]>(opts)
            new PairStream(a, b, ?capture = clientCapture), new PairStream(b, a, ?capture = serverCapture)

    /// Wraps a stream so every ReadAsync returns at most maxStep bytes (tests partial reads / chunk boundaries).
    type private TrickleStream(inner: Stream, maxStep: int) =
        inherit Stream()
        override _.CanRead = true
        override _.CanWrite = true
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position with get () = raise (NotSupportedException()) and set _ = raise (NotSupportedException())
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())
        override _.Flush() = inner.Flush()
        override _.FlushAsync(ct) = inner.FlushAsync(ct)
        override _.Read(b, o, c) = inner.Read(b, o, min c maxStep)
        override _.ReadAsync(buf: Memory<byte>, ct: CancellationToken) =
            let take = min buf.Length maxStep
            inner.ReadAsync(buf.Slice(0, take), ct)
        override _.Write(b, o, c) = inner.Write(b, o, c)
        override _.WriteAsync(buf: ReadOnlyMemory<byte>, ct: CancellationToken) = inner.WriteAsync(buf, ct)
        override _.Dispose(d) = if d then inner.Dispose(); base.Dispose(d)

    [<Fact>]
    let ``VideoWire emits exact tbtun HttpVideo heads and MPEG-TS framing`` () = task {
        use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10.0))
        use clientCapture = new MemoryStream()
        use serverCapture = new MemoryStream()
        let first, second = PairStream.Pair(clientCapture = clientCapture, serverCapture = serverCapture)
        use client = new VideoWire.Connection(first)
        use server = new VideoWire.Connection(second)

        let payload = Encoding.UTF8.GetBytes("hello-from-client-over-video-shell")
        let reply = Encoding.UTF8.GetBytes("hello-from-server-over-video-shell")

        let serverWork = task {
            do! server.ReadRequestHeadAsync(timeout.Token)
            let buf = Array.zeroCreate<byte> payload.Length
            do! server.Body.ReadExactlyAsync(buf.AsMemory(), timeout.Token)
            Assert.Equal<byte>(payload, buf)
            do! server.WriteResponseHeadAsync(timeout.Token)
            do! server.Body.WriteAsync(reply.AsMemory(), timeout.Token)
            do! server.Body.FlushAsync(timeout.Token)
        }

        do! client.WriteRequestHeadAsync("ai.kw92.cyou:8000", timeout.Token)
        do! client.Body.WriteAsync(payload.AsMemory(), timeout.Token)
        do! client.Body.FlushAsync(timeout.Token)
        do! client.ReadResponseHeadAsync(timeout.Token)
        let rbuf = Array.zeroCreate<byte> reply.Length
        do! client.Body.ReadExactlyAsync(rbuf.AsMemory(), timeout.Token)
        Assert.Equal<byte>(reply, rbuf)
        do! serverWork

        let reqWire = clientCapture.ToArray()
        let expectedReqHead = HttpVideo.requestHead "ai.kw92.cyou:8000"
        Assert.True(reqWire.AsSpan(0, expectedReqHead.Length).SequenceEqual(expectedReqHead))
        // First body chunk payload starts with MPEG-TS sync byte 0x47 (PAT packet PID 0x0000).
        let afterHead = reqWire.AsSpan(expectedReqHead.Length)
        let crlf = afterHead.IndexOf([| 13uy; 10uy |].AsSpan())
        Assert.True(crlf > 0)
        Assert.Equal(0x47uy, afterHead.[crlf + 2])
        Assert.Equal(0x40uy, afterHead.[crlf + 3])

        let respWire = serverCapture.ToArray()
        Assert.True(respWire.AsSpan(0, HttpVideo.responseHead.Length).SequenceEqual(HttpVideo.responseHead))
    }

    [<Fact>]
    let ``VideoWire handles 1-byte trickle reads across chunk and MPEG-TS boundaries`` () = task {
        use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15.0))
        let first, second = PairStream.Pair()
        use client = new VideoWire.Connection(first)
        use server = new VideoWire.Connection(new TrickleStream(second, 1))

        let data = Array.init 4096 (fun i -> byte ((i * 37 + 11) &&& 0xFF))
        let serverWork = task {
            do! server.ReadRequestHeadAsync(timeout.Token)
            let got = Array.zeroCreate<byte> data.Length
            do! server.Body.ReadExactlyAsync(got.AsMemory(), timeout.Token)
            Assert.Equal<byte>(data, got)
        }

        do! client.WriteRequestHeadAsync("gateway.test", timeout.Token)
        do! client.Body.WriteAsync(ReadOnlyMemory(data, 0, 7), timeout.Token)
        do! client.Body.WriteAsync(ReadOnlyMemory(data, 7, 500), timeout.Token)
        do! client.Body.FlushAsync(timeout.Token)
        do! client.Body.WriteAsync(ReadOnlyMemory(data, 507, data.Length - 507), timeout.Token)
        do! client.Body.FlushAsync(timeout.Token)
        do! serverWork
    }

    [<Fact>]
    let ``VideoWire streams large 256KB body full-duplex in both directions concurrently`` () = task {
        use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20.0))
        let first, second = PairStream.Pair(capacity = 4) // tight backpressure!
        use client = new VideoWire.Connection(first)
        use server = new VideoWire.Connection(second)

        let c2s = Array.zeroCreate<byte> (256 * 1024)
        let s2c = Array.zeroCreate<byte> (256 * 1024)
        Random(101).NextBytes(c2s)
        Random(202).NextBytes(s2c)

        let serverTask = task {
            do! server.ReadRequestHeadAsync(timeout.Token)
            do! server.WriteResponseHeadAsync(timeout.Token)
            let writer = task {
                let mutable off = 0
                while off < s2c.Length do
                    let take = min 7777 (s2c.Length - off)
                    do! server.Body.WriteAsync(ReadOnlyMemory(s2c, off, take), timeout.Token)
                    do! server.Body.FlushAsync(timeout.Token)
                    off <- off + take
            }
            let reader = task {
                let got = Array.zeroCreate<byte> c2s.Length
                do! server.Body.ReadExactlyAsync(got.AsMemory(), timeout.Token)
                Assert.Equal<byte>(c2s, got)
            }
            let! _ = Task.WhenAll(writer, reader)
            ()
        }

        do! client.WriteRequestHeadAsync("gateway.test", timeout.Token)
        let clientWriter = task {
            let mutable off = 0
            while off < c2s.Length do
                let take = min 9999 (c2s.Length - off)
                do! client.Body.WriteAsync(ReadOnlyMemory(c2s, off, take), timeout.Token)
                do! client.Body.FlushAsync(timeout.Token)
                off <- off + take
        }
        let clientReader = task {
            do! client.ReadResponseHeadAsync(timeout.Token)
            let got = Array.zeroCreate<byte> s2c.Length
            do! client.Body.ReadExactlyAsync(got.AsMemory(), timeout.Token)
            Assert.Equal<byte>(s2c, got)
        }
        let! _ = Task.WhenAll(serverTask, clientWriter, clientReader)
        ()
    }

    [<Fact>]
    let ``VideoWire rejects bare HTTP probes and bare TLS ClientHello`` () = task {
        let httpProbes =
            [ "GET / HTTP/1.1\r\nHost: 83.136.210.113:8000\r\n\r\n"
              "POST /tunnel HTTP/1.1\r\nHost: ai.kw92.cyou:8000\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
              "POST /live/news24.ts HTTP/1.1\r\nHost: ai.kw92.cyou:8000\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
              "POST /live/news24.ts HTTP/1.1\r\nHost: ai.kw92.cyou:8000\r\nContent-Type: video/mp2t\r\nContent-Length: 10\r\n\r\n" ]
        for probe in httpProbes do
            use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5.0))
            let first, second = PairStream.Pair()
            use server = new VideoWire.Connection(second)
            let accepting = server.ReadRequestHeadAsync(timeout.Token)
            let bytes = Encoding.ASCII.GetBytes(probe)
            do! first.WriteAsync(bytes.AsMemory(), timeout.Token)
            do! first.FlushAsync(timeout.Token)
            let! _ = Assert.ThrowsAsync<InvalidDataException>(fun () -> accepting)
            let buf = Array.zeroCreate<byte> 256
            let! n = first.ReadAsync(buf.AsMemory(), timeout.Token)
            Assert.StartsWith("HTTP/1.1 404 Not Found\r\n", Encoding.ASCII.GetString(buf, 0, n))

        // Bare TLS 1.3 ClientHello (starts with 0x16 0x03 0x01 ...)
        use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5.0))
        let first, second = PairStream.Pair()
        use server = new VideoWire.Connection(second)
        let accepting = server.ReadRequestHeadAsync(timeout.Token)
        let tlsHello = [| 0x16uy; 0x03uy; 0x01uy; 0x00uy; 0x05uy; 0x01uy; 0x00uy; 0x00uy; 0x01uy; 0x00uy |]
        do! first.WriteAsync(tlsHello.AsMemory(), timeout.Token)
        do! first.FlushAsync(timeout.Token)
        let! _ = Assert.ThrowsAsync<InvalidDataException>(fun () -> accepting)
        ()
    }

    [<Fact>]
    let ``Handshake and Tunnel work with both ChaCha8 and ChaCha20 suites over VideoWire`` () = task {
        let userUuid = "6f63a515-50d0-4c3c-9c17-3a10ed9ec1f7"
        let credential = Crypto.deriveUserCredential userUuid
        let user : Users.Identity = { Id = "u1"; Nickname = "alice" }
        let resolve (selector: byte[]) : Users.AuthEntry option =
            if CryptographicOperations.FixedTimeEquals(selector, credential.Selector) then
                Some { Identity = user; Key = Array.copy credential.Key; Revoked = CancellationToken.None }
            else None

        for suite in [ Crypto.CipherSuite.ChaCha8Poly1305; Crypto.CipherSuite.ChaCha20Poly1305 ] do
            use timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10.0))
            let first, second = PairStream.Pair()
            use clientWire = new VideoWire.Connection(first)
            use serverWire = new VideoWire.Connection(second)
            let accepting = Handshake.accept serverWire resolve Options.defaults (Crypto.ReplayFilter(60000L)) timeout.Token
            let! cKeys, cPre, cSuite, cLim =
                Handshake.connectWithSuite clientWire (Uri("http://ai.kw92.cyou:8000/")) credential Options.defaults suite timeout.Token
            let! _, sKeys, sPre, sSuite, sLim = accepting
            Assert.Equal(suite, cSuite)
            Assert.Equal(suite, sSuite)
            Assert.Equal<byte>(cKeys.KeyC2S, sKeys.KeyC2S)
            Assert.Equal<byte>(cKeys.KeyS2C, sKeys.KeyS2C)
            Assert.Equal(cLim, sLim)
            use ct = new Tunnel.EncryptedZstdTunnel(clientWire.Body, cKeys, cPre, true, 16, 16, timeout.Token, cSuite)
            use st = new Tunnel.EncryptedZstdTunnel(serverWire.Body, sKeys, sPre, false, 16, 16, timeout.Token, sSuite)
            let ping = Frame.Ping "ping-42!"B
            do! ct.SendAsync(ping, timeout.Token)
            let! got = st.ReceiveAsync(timeout.Token)
            Assert.Equal(Some ping, got)
    }
