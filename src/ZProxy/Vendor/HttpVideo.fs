/// HTTP video-stream outer wrapper for kernel TCP paths.
///
/// Wire format (one TCP path, each direction):
///   HTTP/1.1 head (request "POST /live/<channel>.ts", response "200 OK"),
///   Content-Type: video/mp2t, Transfer-Encoding: chunked, then the body:
///   a sequence of HTTP/1.1 chunks whose concatenated payloads are an MPEG-TS
///   byte stream of 188-byte packets.
///     PID 0x0000  PAT (stream prologue, first packet, payload_unit_start)
///     PID 0x0100  PMT (stream prologue)
///     PID 0x0101  data: PES-like carriage of the inner TBTun byte stream
///     PID 0x1FFF  null packets (stuffing / dummy packets), ignored
///   Each data packet payload is: u16 BE inner length, that many inner bytes,
///   then 0xFF stuffing to the end of the packet.
///
/// The outer chunk boundaries are independent of inner message boundaries:
/// small writes are coalesced into the open chunk when the socket still holds
/// unsent bytes, inner runs are split at random packet/chunk boundaries, and
/// random null packets are inserted while shaping. Nothing waits on a timer,
/// so no latency is added.
module Tbt.Carrier.HttpVideo

open System
open System.Buffers
open System.Buffers.Binary
open System.Threading

[<Literal>]
let PacketSize = 188

[<Literal>]
let PidPat = 0x0000

[<Literal>]
let PidPmt = 0x0100

[<Literal>]
let PidData = 0x0101

[<Literal>]
let PidNull = 0x1FFF

/// Largest inner run carried by one data packet.
[<Literal>]
let MaxPacketPayload = 182

/// Largest outer chunk payload (whole packets).
[<Literal>]
let MaxChunkPayload = 16384

/// Inner bytes after which handshake shaping ends and bulk packing begins.
[<Literal>]
let ShapingBytes = 16384

/// Longest chunk-size line (hex size, optional extension, CRLF) the decoder accepts.
[<Literal>]
let MaxChunkHeaderLength = 128

/// Largest number of bytes reserved before a chunk payload for its size line.
/// The size is written as minimal lowercase hex (no leading zeros) on close.
[<Literal>]
let private MaxChunkHeaderReserve = 6

/// Upper bound on the bytes one Encode call plus its Finish write for n inner bytes.
///
/// Worst case, while shaping: a data packet carries at least 16 inner bytes when the
/// run is split (an unsplit packet carries up to 182), so at most n / 16 + 1 data
/// packets; at most one null packet follows each data packet; at most 2 leading null
/// packets; the prologue adds PAT, PMT and at most 3 null packets. Every packet may
/// sit in its own chunk, and a chunk costs at most 4 hex digits + CRLF before and
/// CRLF after (8 bytes). With n clamped to [0, Int32.MaxValue / 64] this is
/// 392 * (n / 16) + 2040 bytes, far below Int32.MaxValue.
let encodedBound (n: int) =
    let n = max 0 (min n (Int32.MaxValue / 64))
    let dataPackets = n / 16 + 1
    let packets = dataPackets + dataPackets + 2 + 5 + 3
    packets * (PacketSize + 8) + 16

/// Request head of the video wrapper. Ends with CRLF CRLF, at most 1024 bytes.
let requestHead (host: string) =
    Text.Encoding.ASCII.GetBytes(
        "POST /live/news24.ts HTTP/1.1\r\nHost: " + host
        + "\r\nUser-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        + "\r\nAccept: */*\r\nAccept-Language: en-US,en;q=0.9\r\nCache-Control: no-cache\r\nPragma: no-cache"
        + "\r\nContent-Type: video/mp2t\r\nTransfer-Encoding: chunked\r\nConnection: keep-alive\r\n\r\n")

/// Response head of the video wrapper.
let responseHead =
    Text.Encoding.ASCII.GetBytes(
        "HTTP/1.1 200 OK\r\nServer: nginx\r\nContent-Type: video/mp2t\r\nTransfer-Encoding: chunked"
        + "\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccept-Ranges: none\r\n\r\n")

let private videoPath = Text.Encoding.ASCII.GetBytes "POST /live/"

/// True when a complete request head asks for the video wrapper.
let isVideoRequest (head: ReadOnlySpan<byte>) =
    head.Length >= videoPath.Length && head.Slice(0, videoPath.Length).SequenceEqual(ReadOnlySpan videoPath)

let private nextRandom () = uint64 (Random.Shared.NextInt64())

/// Uniform in [lo, hi].
let private randomBetween (lo: int) (hi: int) =
    if hi <= lo then lo
    else lo + int ((nextRandom () >>> 11) % uint64 (hi - lo + 1))

let private writePacketHeader (dst: Span<byte>) (pid: int) (start: bool) (cc: int) (adaptation: bool) =
    dst.[0] <- 0x47uy
    dst.[1] <- byte ((if start then 0x40 else 0) ||| ((pid >>> 8) &&& 0x1F))
    dst.[2] <- byte (pid &&& 0xFF)
    dst.[3] <- byte ((if adaptation then 0x30 else 0x10) ||| (cc &&& 0x0F))

/// CRC-32/MPEG-2.
let private crc32Mpeg (data: ReadOnlySpan<byte>) =
    let mutable crc = 0xFFFFFFFFu
    for i in 0 .. data.Length - 1 do
        crc <- crc ^^^ (uint32 data.[i] <<< 24)
        for _ in 1 .. 8 do
            crc <- if crc &&& 0x80000000u <> 0u then (crc <<< 1) ^^^ 0x04C11DB7u else crc <<< 1
    crc

/// Fill one PSI packet (PAT or PMT) with a section and 0xFF stuffing.
let private writePsi (dst: Span<byte>) (pid: int) (section: byte[]) =
    writePacketHeader dst pid true 0 false
    dst.[4] <- 0uy // pointer_field
    ReadOnlySpan<byte>(section).CopyTo(dst.Slice 5)
    dst.Slice(5 + section.Length, PacketSize - 5 - section.Length).Fill 0xFFuy

let private withCrc (body: byte[]) =
    let crc = crc32Mpeg (ReadOnlySpan<byte> body)
    let s = Array.zeroCreate<byte> (body.Length + 4)
    body.CopyTo(s, 0)
    BinaryPrimitives.WriteUInt32BigEndian(Span(s, body.Length, 4), crc)
    s

/// PAT: program 1 -> PMT PID 0x0100.
let patPacket =
    let p = Array.zeroCreate<byte> PacketSize
    let section =
        withCrc [| 0x00uy; 0xB0uy; 0x0Duy; 0x00uy; 0x01uy; 0xC1uy; 0x00uy; 0x00uy
                   0x00uy; 0x01uy; 0xE1uy; 0x00uy |]
    writePsi (Span<byte> p) PidPat section
    p

/// PMT: PCR on PID 0x0101, one private-data stream (stream_type 0x06) on PID 0x0101.
let pmtPacket =
    let p = Array.zeroCreate<byte> PacketSize
    let section =
        withCrc [| 0x02uy; 0xB0uy; 0x12uy; 0x00uy; 0x01uy; 0xC1uy; 0x00uy; 0x00uy
                   0xE1uy; 0x01uy; 0xF0uy; 0x00uy
                   0x06uy; 0xE1uy; 0x01uy; 0xF0uy; 0x00uy |]
    writePsi (Span<byte> p) PidPmt section
    p

/// Per-direction encoder state of one path.
[<Sealed>]
type Encoder() =
    let mutable ccData = 0
    let mutable innerSeen = 0
    let mutable started = false
    // Open chunk: payload bytes written but chunk not closed yet.
    let mutable chunkOpen = false
    let mutable chunkStart = 0 // index of first payload byte in output
    let mutable chunkReserve = MaxChunkHeaderReserve // bytes reserved before chunkStart
    let mutable chunkTarget = 0 // planned payload bytes of the open chunk
    // Bytes of output at the end of the last Encode call (for coalescing decisions).

    member private _.Shaping = innerSeen < ShapingBytes

    member private this.PlanChunkTarget() =
        if this.Shaping then randomBetween 1 12 * PacketSize
        else MaxChunkPayload

    member private this.OpenChunk(dst: byte[], pos: int) =
        // Reserve room for the size line + CRLF; the real minimal hex size is
        // written on close and the payload moves left over unused reserve bytes.
        // Shaping chunks hold at most 12 packets (plus one closing packet), so
        // 3 hex digits + CRLF always suffice; bulk chunks are bounded by
        // MaxChunkPayload + one packet, so 4 digits + CRLF suffice.
        chunkReserve <- if this.Shaping then 5 else MaxChunkHeaderReserve
        chunkStart <- pos + chunkReserve
        chunkOpen <- true
        chunkTarget <- this.PlanChunkTarget()
        chunkStart

    /// Close the open chunk. Returns the new end position.
    member private _.CloseChunk(dst: byte[], pos: int) =
        if chunkOpen then
            let size = pos - chunkStart
            let digits =
                if size < 0x10 then 1
                elif size < 0x100 then 2
                elif size < 0x1000 then 3
                else 4
            let headerLen = digits + 2
            let unused = chunkReserve - headerLen
            if unused > 0 then
                Buffer.BlockCopy(dst, chunkStart, dst, chunkStart - unused, size)
                chunkStart <- chunkStart - unused
            let p = pos - unused
            let hdr = chunkStart - headerLen
            let digit (d: int) = if d < 10 then byte (48 + d) else byte (87 + d)
            for k in 0 .. digits - 1 do
                dst.[hdr + k] <- digit ((size >>> (4 * (digits - 1 - k))) &&& 15)
            dst.[hdr + digits] <- 13uy
            dst.[hdr + digits + 1] <- 10uy
            dst.[p] <- 13uy
            dst.[p + 1] <- 10uy
            chunkOpen <- false
            p + 2
        else pos

    /// Append one whole packet already written at pos; returns new pos.
    member private this.EndPacket(dst: byte[], pos: int) =
        let p = pos + PacketSize
        if p - chunkStart >= chunkTarget then
            this.CloseChunk(dst, p)
        else p

    member private this.WriteNull(dst: byte[], pos: int) =
        let mutable p = pos
        if not chunkOpen then p <- this.OpenChunk(dst, p)
        let s = Span(dst, p, PacketSize)
        writePacketHeader s PidNull false 0 false
        s.Slice(4).Fill 0xFFuy
        this.EndPacket(dst, p)

    member private this.WritePsi(dst: byte[], pos: int, packet: byte[]) =
        let mutable p = pos
        if not chunkOpen then p <- this.OpenChunk(dst, p)
        packet.AsSpan().CopyTo(Span(dst, p, PacketSize))
        this.EndPacket(dst, p)

    /// One data packet carrying inner.[off..] prefix. Returns inner bytes taken.
    member private this.WriteData(dst: byte[], pos: byref<int>, inner: ReadOnlySpan<byte>, off: int, shaping: bool) =
        let mutable p = pos
        if not chunkOpen then p <- this.OpenChunk(dst, p)
        let left = inner.Length - off
        let mutable take = min MaxPacketPayload left
        // Random splitting while shaping: carry fewer inner bytes than fit.
        if shaping && take > 24 && randomBetween 0 2 = 0 then
            take <- randomBetween 16 (take - 1)
        let s = Span(dst, p, PacketSize)
        writePacketHeader s PidData (off = 0 && innerSeen = 0) ccData false
        ccData <- (ccData + 1) &&& 15
        BinaryPrimitives.WriteUInt16BigEndian(s.Slice(4, 2), uint16 take)
        inner.Slice(off, take).CopyTo(s.Slice 6)
        s.Slice(6 + take, MaxPacketPayload - take).Fill 0xFFuy
        pos <- this.EndPacket(dst, p)
        take

    /// Write the prologue packets (PAT, PMT, a few null packets).
    member private this.WritePrologue(dst: byte[], pos: int) =
        let mutable p = this.WritePsi(dst, pos, patPacket)
        p <- this.WritePsi(dst, p, pmtPacket)
        for _ in 1 .. randomBetween 0 3 do
            p <- this.WriteNull(dst, p)
        p

    /// Encode inner bytes. When coalesce is true and a chunk is still open,
    /// new packets join it (small writes merged). Returns bytes written to dst.
    member this.Encode(inner: ReadOnlySpan<byte>, dst: byte[], start: int, coalesce: bool) =
        let mutable p = start
        let shaping = this.Shaping
        if not started then
            started <- true
            p <- this.WritePrologue(dst, p)
        if not coalesce && chunkOpen then
            p <- this.CloseChunk(dst, p)
        if shaping then
            for _ in 1 .. randomBetween 0 2 do
                p <- this.WriteNull(dst, p)
        let mutable off = 0
        let mutable pos = p
        while off < inner.Length do
            let taken = this.WriteData(dst, &pos, inner, off, shaping && innerSeen + off < ShapingBytes)
            off <- off + taken
            if shaping && off < inner.Length && randomBetween 0 5 = 0 then
                pos <- this.WriteNull(dst, pos)
        // Saturate: a 32-bit counter would wrap after 2 GiB on one path and
        // fall back into shaping mode.
        if innerSeen < ShapingBytes then
            innerSeen <- int (min (int64 ShapingBytes) (int64 innerSeen + int64 inner.Length))
        // Close the chunk unless coalescing may continue it: shaping keeps small
        // chunks, bulk closes at the call end only when the chunk is large.
        if not coalesce then
            pos <- this.CloseChunk(dst, pos)
        pos - start

    /// Close an open chunk (call before the bytes must be parseable by the peer
    /// and nothing more will be coalesced: always safe, costs one chunk frame).
    member this.Finish(dst: byte[], start: int) =
        let p = this.CloseChunk(dst, start)
        p - start

    member _.ChunkOpen = chunkOpen
    /// Inner bytes counted so far, saturated at ShapingBytes (diagnostics/tests).
    member _.InnerSeen = innerSeen

/// Per-direction decoder state of one path.
[<Sealed>]
type Decoder() =
    // Partial packet assembly.
    let packet = Array.zeroCreate<byte> PacketSize
    let mutable packetLen = 0
    // Chunk parsing.
    let mutable inChunk = false
    let mutable chunkLeft = 0
    let mutable afterChunk = 0 // CRLF bytes still expected after a chunk
    let mutable sizeDigits = 0
    let mutable sizeValue = 0
    let mutable sawDigit = false
    let mutable inExt = false
    let mutable sawCr = false // CR of the chunk-size line seen, LF expected next
    let mutable lineLen = 0 // bytes of the current chunk-size line, CRLF included
    let mutable failed = false
    let mutable sawPat = false

    member _.Failed = failed

    member private _.HandlePacket(output: byte[], outPos: int) =
        let pid = ((int packet.[1] &&& 0x1F) <<< 8) ||| int packet.[2]
        let afc = (int packet.[3] >>> 4) &&& 3
        if packet.[0] <> 0x47uy || afc = 0 then
            failed <- true
            outPos
        elif pid = PidPat then
            sawPat <- true
            outPos
        elif pid = PidNull || pid = PidPmt then outPos
        elif pid = PidData then
            let mutable payloadStart = 4
            if afc = 2 then payloadStart <- PacketSize
            elif afc = 3 then payloadStart <- 5 + int packet.[4]
            if payloadStart + 2 > PacketSize then
                failed <- true
                outPos
            else
                let n = (int packet.[payloadStart] <<< 8) ||| int packet.[payloadStart + 1]
                if payloadStart + 2 + n > PacketSize then
                    failed <- true
                    outPos
                else
                    Buffer.BlockCopy(packet, payloadStart + 2, output, outPos, n)
                    outPos + n
        else
            // Unknown PID: a real demux ignores streams it did not select.
            outPos

    /// Feed wire bytes (after the HTTP head). Writes inner bytes to output.
    /// Returns struct (consumed input, produced output). Stops when output is full.
    member this.Decode(input: ReadOnlySpan<byte>, output: byte[], outStart: int, outLimit: int) =
        let mutable i = 0
        let mutable o = outStart
        let mutable go = not failed
        while go && i < input.Length do
            if not inChunk then
                if afterChunk > 0 then
                    let b = input.[i]
                    if (afterChunk = 2 && b <> 13uy) || (afterChunk = 1 && b <> 10uy) then
                        failed <- true
                        go <- false
                    else
                        afterChunk <- afterChunk - 1
                        i <- i + 1
                else
                    let b = input.[i]
                    lineLen <- lineLen + 1
                    if lineLen > MaxChunkHeaderLength then
                        // Unbounded extensions would let a peer hold the decoder forever.
                        failed <- true
                        go <- false
                    elif sawCr then
                        if b <> 10uy then failed <- true; go <- false
                        else
                            i <- i + 1
                            chunkLeft <- sizeValue
                            sizeDigits <- 0
                            sizeValue <- 0
                            sawDigit <- false
                            inExt <- false
                            sawCr <- false
                            lineLen <- 0
                            if chunkLeft = 0 then
                                // Terminating chunk: the stream never ends normally.
                                failed <- true
                                go <- false
                            else inChunk <- true
                    elif b = 13uy then
                        if not sawDigit then failed <- true; go <- false
                        else
                            sawCr <- true
                            i <- i + 1
                    elif b = 10uy then
                        // Bare LF: chunk lines end with CRLF only.
                        failed <- true
                        go <- false
                    elif inExt then i <- i + 1
                    elif b = 59uy then inExt <- true; i <- i + 1
                    else
                        let v =
                            if b >= 48uy && b <= 57uy then int b - 48
                            elif b >= 97uy && b <= 102uy then int b - 87
                            elif b >= 65uy && b <= 70uy then int b - 55
                            else -1
                        if v < 0 || sizeDigits >= 6 then failed <- true; go <- false
                        else
                            sizeValue <- (sizeValue <<< 4) ||| v
                            sizeDigits <- sizeDigits + 1
                            sawDigit <- true
                            i <- i + 1
            else
                // Inside chunk payload: assemble packets.
                // A completed packet may yield up to MaxPacketPayload bytes, whatever
                // part of it is already assembled: never start/continue a packet
                // unless that much output room is guaranteed.
                if o + MaxPacketPayload > outLimit then
                    go <- false
                else
                    let n = min (PacketSize - packetLen) (min chunkLeft (input.Length - i))
                    input.Slice(i, n).CopyTo(Span(packet, packetLen, n))
                    packetLen <- packetLen + n
                    i <- i + n
                    chunkLeft <- chunkLeft - n
                    if packetLen = PacketSize then
                        packetLen <- 0
                        o <- this.HandlePacket(output, o)
                        if failed then go <- false
                    if chunkLeft = 0 && not failed then
                        if packetLen <> 0 then
                            // Chunks carry whole packets.
                            failed <- true
                            go <- false
                        else
                            inChunk <- false
                            afterChunk <- 2
        struct (i, o - outStart)

