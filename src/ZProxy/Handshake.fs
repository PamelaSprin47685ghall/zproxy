namespace ZProxy

open System
open System.Buffers.Binary
open System.IO
open System.Security.Cryptography
open System.Text
open System.Threading
open System.Threading.Tasks
open Tbt.Crypto

module Handshake =
    [<Literal>]
    let VersionHeader = "X-Zproxy-Version"

    [<Literal>]
    let private MaxHelloPlainBytes = 128

    exception VersionMismatch of string

    let private sanitizeRelease (value: string) =
        if not (isNull value) && value.Length <= 32 then
            match Version.TryParse(value) with
            | true, version when version.Build >= 0 && version.Revision < 0 && version.ToString(3) = value -> value
            | _ -> "unknown"
        else "unknown"

    let private upgradeMessage subject peerRelease =
        $"zproxy version mismatch: local {Crypto.Release}, peer {sanitizeRelease peerRelease}. Upgrade {subject}; the client and server must use the exact same release."

    let private encodeLimits (dst: Span<byte>) (limits: Options.Limits) =
        dst.[0] <- byte limits.UploadWindowLog
        dst.[1] <- byte limits.DownloadWindowLog
        BinaryPrimitives.WriteUInt16BigEndian(dst.Slice(2, 2), uint16 limits.MaxStreams)
        BinaryPrimitives.WriteInt32BigEndian(dst.Slice(4, 4), limits.StreamWindowBytes)

    let private decodeLimits (src: ReadOnlySpan<byte>) =
        Options.validate
            { UploadWindowLog = int src.[0]
              DownloadWindowLog = int src.[1]
              MaxStreams = int (BinaryPrimitives.ReadUInt16BigEndian(src.Slice(2, 2)))
              StreamWindowBytes = BinaryPrimitives.ReadInt32BigEndian(src.Slice(4, 4)) }

    let private encodeClientHello (suite: Crypto.CipherSuite) (release: string) (limits: Options.Limits) =
        let rel = Encoding.ASCII.GetBytes(release)
        if rel.Length = 0 || rel.Length > 32 then invalidArg "release" "Invalid release string."
        let bytes = Array.zeroCreate<byte> (4 + 1 + 1 + rel.Length + 8)
        "ZPX6"B.CopyTo(bytes, 0)
        bytes.[4] <- byte suite
        bytes.[5] <- byte rel.Length
        rel.CopyTo(bytes, 6)
        encodeLimits (bytes.AsSpan(6 + rel.Length, 8)) limits
        bytes

    let private decodeClientHello (bytes: byte[]) =
        if bytes.Length < 15 || not (bytes.AsSpan(0, 4).SequenceEqual("ZPX6"B)) then
            raise (InvalidDataException("Unsupported tunnel handshake."))
        let suite =
            match Crypto.tryParseSuite bytes.[4] with
            | Some s -> s
            | None -> raise (InvalidDataException("Unsupported cipher suite."))
        let relLen = int bytes.[5]
        if relLen = 0 || relLen > 32 || bytes.Length <> 6 + relLen + 8 then
            raise (InvalidDataException("Invalid tunnel handshake payload."))
        let release = Encoding.ASCII.GetString(bytes, 6, relLen)
        let limits = decodeLimits (ReadOnlySpan(bytes, 6 + relLen, 8))
        suite, release, limits

    let private encodeServerHello (status: byte) (suite: Crypto.CipherSuite) (release: string) (limits: Options.Limits) =
        let rel = Encoding.ASCII.GetBytes(release)
        if rel.Length = 0 || rel.Length > 32 then invalidArg "release" "Invalid release string."
        let bytes = Array.zeroCreate<byte> (4 + 1 + 1 + 1 + rel.Length + 8)
        "ZPX6"B.CopyTo(bytes, 0)
        bytes.[4] <- status
        bytes.[5] <- byte suite
        bytes.[6] <- byte rel.Length
        rel.CopyTo(bytes, 7)
        encodeLimits (bytes.AsSpan(7 + rel.Length, 8)) limits
        bytes

    let private decodeServerHello (bytes: byte[]) =
        if bytes.Length < 16 || not (bytes.AsSpan(0, 4).SequenceEqual("ZPX6"B)) then
            raise (InvalidDataException("Unsupported tunnel server handshake."))
        let status = bytes.[4]
        let suite =
            match Crypto.tryParseSuite bytes.[5] with
            | Some s -> s
            | None -> raise (InvalidDataException("Unsupported cipher suite."))
        let relLen = int bytes.[6]
        if relLen = 0 || relLen > 32 || bytes.Length <> 7 + relLen + 8 then
            raise (InvalidDataException("Invalid tunnel server handshake payload."))
        let release = Encoding.ASCII.GetString(bytes, 7, relLen)
        let limits = decodeLimits (ReadOnlySpan(bytes, 7 + relLen, 8))
        status, suite, release, limits

    let private writeEncryptedHello (stream: Stream) (key: byte[]) (direction: byte[]) (aad: byte[]) (plain: byte[]) (ct: CancellationToken) = task {
        let aead = Crypto.createAead Crypto.CipherSuite.ChaCha20Poly1305 key
        try
            let nonce = Crypto.makeNonce direction 0UL
            let frame = Array.zeroCreate<byte> (2 + plain.Length + 16)
            BinaryPrimitives.WriteUInt16BigEndian(frame.AsSpan(0, 2), uint16 plain.Length)
            aead.Encrypt(ReadOnlySpan(nonce), ReadOnlySpan(plain), frame.AsSpan(2, plain.Length), frame.AsSpan(2 + plain.Length, 16), ReadOnlySpan(aad))
            do! stream.WriteAsync(frame.AsMemory(), ct)
        finally
            aead.Wipe()
    }

    let private readEncryptedHello (stream: Stream) (key: byte[]) (direction: byte[]) (aad: byte[]) (ct: CancellationToken) = task {
        let lenBuf = Array.zeroCreate<byte> 2
        do! stream.ReadExactlyAsync(lenBuf.AsMemory(), ct)
        let length = int (BinaryPrimitives.ReadUInt16BigEndian(ReadOnlySpan(lenBuf)))
        if length < 15 || length > MaxHelloPlainBytes then
            raise (InvalidDataException("Invalid handshake length."))
        let body = Array.zeroCreate<byte> (length + 16)
        do! stream.ReadExactlyAsync(body.AsMemory(), ct)
        let aead = Crypto.createAead Crypto.CipherSuite.ChaCha20Poly1305 key
        try
            let nonce = Crypto.makeNonce direction 0UL
            let plain = Array.zeroCreate<byte> length
            if not (aead.TryDecrypt(ReadOnlySpan(nonce), ReadOnlySpan(body, 0, length), ReadOnlySpan(body, length, 16), plain.AsSpan(), ReadOnlySpan(aad))) then
                CryptographicOperations.ZeroMemory(plain.AsSpan())
                raise (InvalidDataException("Handshake authentication failed."))
            return plain
        finally
            aead.Wipe()
    }

    let private concatBytes (parts: byte[] list) =
        let total = parts |> List.sumBy (fun p -> p.Length)
        let out = Array.zeroCreate<byte> total
        let mutable pos = 0
        for p in parts do
            p.CopyTo(out, pos)
            pos <- pos + p.Length
        out

    let private zeroKeys (keys: Crypto.SessionKeys) =
        CryptographicOperations.ZeroMemory(keys.KeyC2S.AsSpan())
        CryptographicOperations.ZeroMemory(keys.KeyS2C.AsSpan())

    let connectWithSuite (wire: VideoWire.Connection) (server: Uri) (credential: Crypto.UserCredential)
                         (limits: Options.Limits) (suite: Crypto.CipherSuite) (ct: CancellationToken) = task {
        Options.validate limits |> ignore
        if isNull (box credential) || isNull credential.Selector || credential.Selector.Length <> 32
           || isNull credential.Key || credential.Key.Length <> 32 then
            invalidArg "credential" "Invalid user credential."
        let preamble, _ = Crypto.createPreamble ()
        let clientPriv = Array.zeroCreate<byte> X25519.KeyLength
        let clientPub = Array.zeroCreate<byte> X25519.KeyLength
        let shared = Array.zeroCreate<byte> X25519.KeyLength
        RandomNumberGenerator.Fill(clientPriv)
        if not (X25519.publicKey (ReadOnlySpan(clientPriv)) (Span(clientPub))) then
            raise (CryptographicException("Failed to generate X25519 public key."))
        let helloKeyC2S = Crypto.deriveKey credential.Key preamble Crypto.InfoHelloC2S
        let mutable helloKeyS2C: byte[] = null
        let mutable ikm: byte[] = null
        try
            do! wire.WriteRequestHeadAsync(server.Authority, ct)
            do! wire.Body.WriteAsync(credential.Selector.AsMemory(), ct)
            do! wire.Body.WriteAsync(preamble.AsMemory(), ct)
            do! wire.Body.WriteAsync(clientPub.AsMemory(), ct)
            let aadC2S = concatBytes [ credential.Selector; preamble; clientPub ]
            let helloPlain = encodeClientHello suite Crypto.Release limits
            do! writeEncryptedHello wire.Body helloKeyC2S Crypto.DirC2S aadC2S helloPlain ct
            do! wire.Body.FlushAsync(ct)

            do! wire.ReadResponseHeadAsync(ct)
            let serverPub = Array.zeroCreate<byte> X25519.KeyLength
            do! wire.Body.ReadExactlyAsync(serverPub.AsMemory(), ct)
            if not (X25519.compute (ReadOnlySpan(clientPriv)) (ReadOnlySpan(serverPub)) (Span(shared))) then
                raise (InvalidDataException("Invalid server X25519 public key."))
            ikm <- X25519.ikm (ReadOnlySpan(credential.Key)) (ReadOnlySpan(shared))
            let salt = concatBytes [ preamble; clientPub; serverPub ]
            helloKeyS2C <- Crypto.deriveKey ikm salt Crypto.InfoHelloS2C
            let! serverPlain = readEncryptedHello wire.Body helloKeyS2C Crypto.DirS2C salt ct
            let status, agreedSuite, serverRelease, agreed = decodeServerHello serverPlain
            if status = 1uy || serverRelease <> Crypto.Release then
                raise (VersionMismatch(upgradeMessage "the out-of-date peer" serverRelease))
            if status <> 0uy then
                raise (InvalidDataException("The tunnel server rejected the handshake."))
            if agreedSuite <> suite then
                raise (InvalidDataException("The server selected an unexpected cipher suite."))
            if Options.negotiate agreed limits <> agreed then
                raise (InvalidDataException("The server exceeded the offered limits."))
            let keys = Crypto.deriveSessionKeysWithDh credential.Key shared preamble clientPub serverPub
            return keys, preamble, agreedSuite, agreed
        finally
            CryptographicOperations.ZeroMemory(clientPriv.AsSpan())
            CryptographicOperations.ZeroMemory(shared.AsSpan())
            CryptographicOperations.ZeroMemory(helloKeyC2S.AsSpan())
            if not (isNull helloKeyS2C) then CryptographicOperations.ZeroMemory(helloKeyS2C.AsSpan())
            if not (isNull ikm) then CryptographicOperations.ZeroMemory(ikm.AsSpan())
    }

    let connect (wire: VideoWire.Connection) (server: Uri) (credential: Crypto.UserCredential)
                (limits: Options.Limits) (ct: CancellationToken) =
        connectWithSuite wire server credential limits Crypto.DefaultSuite ct

    let accept (wire: VideoWire.Connection) (resolve: byte[] -> Users.AuthEntry option)
               (allowed: Options.Limits) (replay: Crypto.ReplayFilter) (ct: CancellationToken) = task {
        do! wire.ReadRequestHeadAsync(ct)
        let selector = Array.zeroCreate<byte> 32
        do! wire.Body.ReadExactlyAsync(selector.AsMemory(), ct)
        let entry =
            match resolve selector with
            | Some entry -> entry
            | None -> raise (InvalidDataException("The tunnel credentials were rejected."))
        let serverPriv = Array.zeroCreate<byte> X25519.KeyLength
        let serverPub = Array.zeroCreate<byte> X25519.KeyLength
        let shared = Array.zeroCreate<byte> X25519.KeyLength
        let mutable helloKeyC2S: byte[] = null
        let mutable helloKeyS2C: byte[] = null
        let mutable ikm: byte[] = null
        try
            if entry.Revoked.IsCancellationRequested then
                raise (InvalidDataException("The tunnel credentials were rejected."))
            use active = CancellationTokenSource.CreateLinkedTokenSource(ct, entry.Revoked)
            let preamble = Array.zeroCreate<byte> 32
            do! wire.Body.ReadExactlyAsync(preamble.AsMemory(), active.Token)
            let clientPub = Array.zeroCreate<byte> X25519.KeyLength
            do! wire.Body.ReadExactlyAsync(clientPub.AsMemory(), active.Token)
            let parsed =
                match Crypto.parsePreamble (ReadOnlySpan(preamble)) with
                | Ok value -> value
                | Error error -> raise (InvalidDataException(error))
            helloKeyC2S <- Crypto.deriveKey entry.Key preamble Crypto.InfoHelloC2S
            let aadC2S = concatBytes [ selector; preamble; clientPub ]
            let! clientPlain = readEncryptedHello wire.Body helloKeyC2S Crypto.DirC2S aadC2S active.Token
            let suite, clientRelease, offered = decodeClientHello clientPlain
            if entry.Revoked.IsCancellationRequested then
                raise (InvalidDataException("The tunnel credentials were rejected."))
            // Only authenticated users can occupy the replay table.
            if not (replay.Validate(parsed)) then
                raise (InvalidDataException("The handshake expired or was already used."))

            RandomNumberGenerator.Fill(serverPriv)
            if not (X25519.publicKey (ReadOnlySpan(serverPriv)) (Span(serverPub))) then
                raise (CryptographicException("Failed to generate server X25519 public key."))
            if not (X25519.compute (ReadOnlySpan(serverPriv)) (ReadOnlySpan(clientPub)) (Span(shared))) then
                raise (InvalidDataException("Invalid client X25519 public key."))
            ikm <- X25519.ikm (ReadOnlySpan(entry.Key)) (ReadOnlySpan(shared))
            let salt = concatBytes [ preamble; clientPub; serverPub ]
            helloKeyS2C <- Crypto.deriveKey ikm salt Crypto.InfoHelloS2C

            if clientRelease <> Crypto.Release then
                do! wire.WriteResponseHeadAsync(active.Token)
                do! wire.Body.WriteAsync(serverPub.AsMemory(), active.Token)
                let rejectPlain = encodeServerHello 1uy suite Crypto.Release allowed
                do! writeEncryptedHello wire.Body helloKeyS2C Crypto.DirS2C salt rejectPlain active.Token
                do! wire.Body.FlushAsync(active.Token)
                raise (VersionMismatch(upgradeMessage "the client" clientRelease))

            let agreed = Options.negotiate offered allowed
            let keys = Crypto.deriveSessionKeysWithDh entry.Key shared preamble clientPub serverPub
            try
                do! wire.WriteResponseHeadAsync(active.Token)
                do! wire.Body.WriteAsync(serverPub.AsMemory(), active.Token)
                let okPlain = encodeServerHello 0uy suite Crypto.Release agreed
                do! writeEncryptedHello wire.Body helloKeyS2C Crypto.DirS2C salt okPlain active.Token
                do! wire.Body.FlushAsync(active.Token)
                active.Token.ThrowIfCancellationRequested()
                return entry, keys, preamble, suite, agreed
            with error ->
                zeroKeys keys
                return raise error
        finally
            CryptographicOperations.ZeroMemory(entry.Key.AsSpan())
            CryptographicOperations.ZeroMemory(serverPriv.AsSpan())
            CryptographicOperations.ZeroMemory(shared.AsSpan())
            if not (isNull helloKeyC2S) then CryptographicOperations.ZeroMemory(helloKeyC2S.AsSpan())
            if not (isNull helloKeyS2C) then CryptographicOperations.ZeroMemory(helloKeyS2C.AsSpan())
            if not (isNull ikm) then CryptographicOperations.ZeroMemory(ikm.AsSpan())
    }
