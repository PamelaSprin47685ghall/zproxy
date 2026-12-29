namespace ZProxy

open System
open System.IO
open System.Text
open System.Threading
open System.Threading.Tasks
open Tbt.Carrier

/// HTTP/1.1 keep-alive full-duplex video-stream wire transport (tbtun HttpVideo format).
/// Strictly video-only: bare HTTP/1.1 (GET /, POST /tunnel, etc.) and bare TLS are rejected.
module VideoWire =
    [<Literal>]
    let private MaxHeadBytes = 4096

    [<Literal>]
    let private BufferSize = 65536

    [<Literal>]
    let private MaxWriteSlice = 16384

    let private notFoundResponse =
        Encoding.ASCII.GetBytes(
            "HTTP/1.1 404 Not Found\r\nServer: nginx\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")

    let private isAsciiHttpStart (b: byte) =
        b >= byte 'A' && b <= byte 'Z'

    let private findHeaderEnd (buf: byte[]) (count: int) =
        let mutable found = -1
        let mutable i = 0
        while i + 3 < count && found < 0 do
            if buf.[i] = 13uy && buf.[i + 1] = 10uy && buf.[i + 2] = 13uy && buf.[i + 3] = 10uy then
                found <- i + 4
            i <- i + 1
        found

    let private parseHeaders (headBytes: byte[]) =
        let text = Encoding.Latin1.GetString(headBytes, 0, headBytes.Length - 4)
        let lines = text.Split("\r\n")
        if lines.Length = 0 then
            raise (InvalidDataException("Empty HTTP head."))
        let startLine = lines.[0]
        let headers = ResizeArray<string * string>(lines.Length)
        for i = 1 to lines.Length - 1 do
            let line = lines.[i]
            let colon = line.IndexOf(':')
            if colon <= 0 then
                raise (InvalidDataException("Invalid HTTP header line."))
            headers.Add(line.Substring(0, colon), line.Substring(colon + 1).Trim(' ', '\t'))
        startLine, headers

    let private headerValues (name: string) (headers: ResizeArray<string * string>) =
        [ for (k, v) in headers do
            if k.Equals(name, StringComparison.OrdinalIgnoreCase) then yield v ]

    let private requireVideoHeaders (headers: ResizeArray<string * string>) =
        match headerValues "transfer-encoding" headers with
        | [ v ] when v.Equals("chunked", StringComparison.OrdinalIgnoreCase) -> ()
        | _ -> raise (InvalidDataException("Video stream requires chunked Transfer-Encoding."))
        if not (List.isEmpty (headerValues "content-length" headers)) then
            raise (InvalidDataException("Video stream cannot have Content-Length."))
        match headerValues "content-type" headers with
        | [ v ] when v.Equals("video/mp2t", StringComparison.OrdinalIgnoreCase) -> ()
        | _ -> raise (InvalidDataException("Video stream requires Content-Type: video/mp2t."))

    /// Full-duplex MPEG-TS-over-chunked-HTTP body stream backed by tbtun's HttpVideo codec.
    /// Safe for one concurrent reader and one concurrent writer.
    type VideoBodyStream(inner: Stream, rxBuf: byte[], initialRxStart: int, initialRxEnd: int) =
        inherit Stream()
        let encoder = HttpVideo.Encoder()
        let decoder = HttpVideo.Decoder()
        let mutable rxStart = initialRxStart
        let mutable rxEnd = initialRxEnd
        let decBuf = Array.zeroCreate<byte> BufferSize
        let mutable decStart = 0
        let mutable decEnd = 0
        let mutable txBuf = Array.zeroCreate<byte> BufferSize
        let mutable txLen = 0
        let mutable disposed = false

        let ensureTxRoom (needed: int) =
            if txLen + needed > txBuf.Length then
                let nextSize = max (txBuf.Length * 2) (txLen + needed)
                let next = Array.zeroCreate<byte> nextSize
                if txLen > 0 then Buffer.BlockCopy(txBuf, 0, next, 0, txLen)
                txBuf <- next

        member internal _.SetInitialRx(startPos: int, endPos: int) =
            rxStart <- startPos
            rxEnd <- endPos

        override _.CanRead = true
        override _.CanWrite = true
        override _.CanSeek = false
        override _.Length = raise (NotSupportedException())
        override _.Position
            with get () = raise (NotSupportedException())
            and set _ = raise (NotSupportedException())
        override _.Seek(_, _) = raise (NotSupportedException())
        override _.SetLength(_) = raise (NotSupportedException())

        override this.Read(buffer, offset, count) =
            this.ReadAsync(Memory(buffer, offset, count), CancellationToken.None).AsTask().GetAwaiter().GetResult()

        override this.Write(buffer, offset, count) =
            this.WriteAsync(ReadOnlyMemory(buffer, offset, count), CancellationToken.None).AsTask().GetAwaiter().GetResult()

        override this.Flush() =
            this.FlushAsync(CancellationToken.None).GetAwaiter().GetResult()

        override _.WriteAsync(buffer: ReadOnlyMemory<byte>, ct: CancellationToken) : ValueTask =
            if disposed then raise (ObjectDisposedException(nameof VideoBodyStream))
            if buffer.Length = 0 then ValueTask.CompletedTask
            else
                ValueTask(task {
                    let mutable offset = 0
                    while offset < buffer.Length do
                        let take = min MaxWriteSlice (buffer.Length - offset)
                        if txLen > BufferSize && encoder.ChunkOpen then
                            ensureTxRoom 16
                            txLen <- txLen + encoder.Finish(txBuf, txLen)
                            if txLen > 0 then
                                do! inner.WriteAsync(ReadOnlyMemory(txBuf, 0, txLen), ct)
                                txLen <- 0
                        let bound = HttpVideo.encodedBound take
                        ensureTxRoom bound
                        let slice = buffer.Slice(offset, take)
                        let written = encoder.Encode(slice.Span, txBuf, txLen, true)
                        txLen <- txLen + written
                        offset <- offset + take
                        if not encoder.ChunkOpen && txLen > 0 then
                            do! inner.WriteAsync(ReadOnlyMemory(txBuf, 0, txLen), ct)
                            txLen <- 0
                })

        override this.WriteAsync(buffer: byte[], offset: int, count: int, ct: CancellationToken) : Task =
            (this.WriteAsync(ReadOnlyMemory(buffer, offset, count), ct)).AsTask()

        override _.FlushAsync(ct: CancellationToken) : Task =
            if disposed then raise (ObjectDisposedException(nameof VideoBodyStream))
            task {
                if encoder.ChunkOpen then
                    ensureTxRoom 16
                    txLen <- txLen + encoder.Finish(txBuf, txLen)
                if txLen > 0 then
                    do! inner.WriteAsync(ReadOnlyMemory(txBuf, 0, txLen), ct)
                    txLen <- 0
                do! inner.FlushAsync(ct)
            }

        override _.ReadAsync(buffer: Memory<byte>, ct: CancellationToken) : ValueTask<int> =
            if disposed then raise (ObjectDisposedException(nameof VideoBodyStream))
            if buffer.Length = 0 then ValueTask<int>(0)
            else
                ValueTask<int>(task {
                    let mutable result = -1
                    while result < 0 do
                        if decEnd > decStart then
                            let take = min buffer.Length (decEnd - decStart)
                            ReadOnlySpan(decBuf, decStart, take).CopyTo(buffer.Span)
                            decStart <- decStart + take
                            result <- take
                        else
                            decStart <- 0
                            decEnd <- 0
                            let mutable decoding = true
                            while decoding && rxEnd > rxStart && decBuf.Length - decEnd >= HttpVideo.MaxPacketPayload do
                                let struct (used, produced) =
                                    decoder.Decode(ReadOnlySpan(rxBuf, rxStart, rxEnd - rxStart), decBuf, decEnd, decBuf.Length)
                                rxStart <- rxStart + used
                                decEnd <- decEnd + produced
                                if decoder.Failed then
                                    raise (InvalidDataException("Invalid HTTP video stream framing."))
                                if used = 0 && produced = 0 then
                                    decoding <- false
                            if decEnd > decStart then
                                ()
                            else
                                if rxStart > 0 then
                                    let rem = rxEnd - rxStart
                                    if rem > 0 then Buffer.BlockCopy(rxBuf, rxStart, rxBuf, 0, rem)
                                    rxStart <- 0
                                    rxEnd <- rem
                                if rxEnd = rxBuf.Length then
                                    raise (InvalidDataException("HTTP video stream receive buffer stalled."))
                                let! received = inner.ReadAsync(Memory(rxBuf, rxEnd, rxBuf.Length - rxEnd), ct)
                                if received = 0 then
                                    if rxEnd > rxStart then
                                        raise (EndOfStreamException("Truncated HTTP video stream."))
                                    result <- 0
                                else
                                    rxEnd <- rxEnd + received
                    return result
                })

        override this.ReadAsync(buffer: byte[], offset: int, count: int, ct: CancellationToken) : Task<int> =
            this.ReadAsync(Memory(buffer, offset, count), ct).AsTask()

        override _.Dispose(disposing: bool) =
            if not disposed then
                disposed <- true
                if disposing then
                    try inner.Dispose() with _ -> ()
            base.Dispose(disposing)

    /// One HTTP/1.1 keep-alive full-duplex video connection.
    type Connection(stream: Stream) =
        let rxBuf = Array.zeroCreate<byte> BufferSize
        let body = new VideoBodyStream(stream, rxBuf, 0, 0)
        let mutable headRead = false
        let mutable disposed = false

        let readHeadBytesAsync (ct: CancellationToken) = task {
            if headRead then invalidOp "HTTP head already read."
            let mutable count = 0
            let mutable headerEnd = -1
            while headerEnd < 0 do
                let readCap = min (MaxHeadBytes - count) (rxBuf.Length - count)
                if readCap <= 0 then
                    raise (InvalidDataException("HTTP head exceeded maximum length."))
                let! received = stream.ReadAsync(Memory(rxBuf, count, readCap), ct)
                if received = 0 then
                    raise (EndOfStreamException("HTTP head is incomplete."))
                if count = 0 && not (isAsciiHttpStart rxBuf.[0]) then
                    // Reject bare TLS (0x16 ...) or binary probes immediately.
                    raise (InvalidDataException("Rejected non-HTTP connection."))
                count <- count + received
                headerEnd <- findHeaderEnd rxBuf count
                if headerEnd < 0 && count >= MaxHeadBytes then
                    raise (InvalidDataException("HTTP head exceeded maximum length."))
            headRead <- true
            let headBytes = Array.zeroCreate<byte> headerEnd
            Buffer.BlockCopy(rxBuf, 0, headBytes, 0, headerEnd)
            body.SetInitialRx(headerEnd, count)
            return headBytes
        }

        member _.Body : Stream = body :> Stream

        /// Client: write the tbtun-identical HTTP/1.1 video request head.
        member _.WriteRequestHeadAsync(host: string, ct: CancellationToken) : Task = task {
            if String.IsNullOrWhiteSpace(host) then invalidArg "host" "Host cannot be empty."
            let head = HttpVideo.requestHead host
            do! stream.WriteAsync(ReadOnlyMemory(head), ct)
        }

        /// Client: read and validate the HTTP/1.1 video response head.
        member _.ReadResponseHeadAsync(ct: CancellationToken) : Task = task {
            let! headBytes = readHeadBytesAsync ct
            let startLine, headers = parseHeaders headBytes
            if not (startLine.StartsWith("HTTP/1.1 200 ", StringComparison.Ordinal)) then
                raise (IOException("The video tunnel server rejected the connection."))
            requireVideoHeaders headers
        }

        /// Server: read and strictly validate the HTTP/1.1 video request head.
        /// Rejects bare HTTP (GET /, POST /tunnel, etc.) and bare TLS immediately.
        member _.ReadRequestHeadAsync(ct: CancellationToken) : Task = task {
            let! headBytes = readHeadBytesAsync ct
            let mutable rejectHttp = true
            try
                if not (HttpVideo.isVideoRequest (ReadOnlySpan(headBytes))) then
                    raise (InvalidDataException("Rejected non-video HTTP request."))
                let startLine, headers = parseHeaders headBytes
                if not (startLine.EndsWith(" HTTP/1.1", StringComparison.Ordinal)) then
                    raise (InvalidDataException("Video tunnel requires HTTP/1.1."))
                match headerValues "host" headers with
                | [ h ] when not (String.IsNullOrWhiteSpace(h)) -> ()
                | _ -> raise (InvalidDataException("Video tunnel requires one Host header."))
                requireVideoHeaders headers
                rejectHttp <- false
            with ex when rejectHttp ->
                try
                    do! stream.WriteAsync(ReadOnlyMemory(notFoundResponse), ct)
                    do! stream.FlushAsync(ct)
                with _ -> ()
                return raise ex
        }

        /// Server: write the tbtun-identical HTTP/1.1 video response head.
        member _.WriteResponseHeadAsync(ct: CancellationToken) : Task = task {
            do! stream.WriteAsync(ReadOnlyMemory(HttpVideo.responseHead), ct)
        }

        interface IDisposable with
            member _.Dispose() =
                if not disposed then
                    disposed <- true
                    body.Dispose()
