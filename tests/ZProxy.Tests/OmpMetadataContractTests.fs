namespace ZProxy.Tests

open System
open System.IO
open System.Text
open System.Text.Json
open Xunit
open ZProxy

/// Contract tests for the post-ag2api metadata boundary. The Antigravity codec
/// is gone: validateRecipe must reject antigravity2api and any agProvider
/// family, and the request-preparation hook must not exist in the pipeline.
module OmpMetadataContractTests =
    let private recipe = """{"api":"openai-completions","provider":"example","id":"model","reasoning":true,"input":["text"],"contextWindow":8192,"maxTokens":1024,"compat":{}}"""

    let private metadata value =
        let encoded = JsonSerializer.Serialize<string>(value)
        Encoding.UTF8.GetBytes("""{"decoder":"omp-response","version":1,"modelAlias":"public","requestId":"request","attempt":1,"isStreaming":true,"recipe":""" + encoded + "}")

    let private accepts value =
        OmpMetadata.read (metadata value) |> ignore

    let private rejects value =
        Assert.Throws<InvalidDataException>(fun () -> accepts value) |> ignore

    [<Fact>]
    let ``Every ordinary codec api still passes the boundary`` () =
        for api in [ "openai-completions"; "openai-responses"; "anthropic-messages"; "google-generative-ai"; "google-gemini-cli" ] do
            accepts (recipe.Replace("openai-completions", api))

    [<Fact>]
    let ``The retired antigravity2api codec is rejected`` () =
        let ag = recipe.Replace("openai-completions", "antigravity2api")
        rejects ag
        rejects (ag.Replace("example", "google-antigravity"))
        for family in [ "google"; "anthropic"; "openai" ] do
            rejects (ag.Replace("\"compat\":{}", "\"compat\":{\"agProvider\":\"" + family + "\"}"))
            rejects (ag.Replace("example", "google-antigravity").Replace("\"compat\":{}", "\"compat\":{\"agProvider\":\"" + family + "\"}"))

    [<Fact>]
    let ``The agProvider family key is rejected inside every ordinary api`` () =
        for api in [ "openai-completions"; "openai-responses"; "anthropic-messages"; "google-generative-ai"; "google-gemini-cli" ] do
            let ordinary = recipe.Replace("openai-completions", api)
            for family in [ "google"; "anthropic"; "openai"; "bogus" ] do
                rejects (ordinary.Replace("\"compat\":{}", "\"compat\":{\"agProvider\":\"" + family + "\"}"))
            // A family beside a legitimate compat key must not slip through either.
            rejects (ordinary.Replace("\"compat\":{}", "\"compat\":{\"toolNamePrefix\":\"mcp__omp__\",\"agProvider\":\"google\"}"))

    [<Fact>]
    let ``Ordinary compat keys still pass after the cleanup`` () =
        for compat in [ "\"toolNamePrefix\":\"mcp__omp__\""
                        "\"mistralReasoningContentParts\":true"
                        "\"streamMarkupHealingPattern\":\"thinking\""
                        "\"streamMarkupHealingPattern\":null" ] do
            accepts (recipe.Replace("\"compat\":{}", "\"compat\":{" + compat + "}"))

    [<Fact>]
    let ``Validation order does not leak the retired codec through another error`` () =
        // An antigravity2api recipe whose other fields are also wrong must fail
        // regardless of which rule the implementation checks first; it must
        // never be silently accepted because a sibling field looked valid.
        let ag = recipe.Replace("openai-completions", "antigravity2api")
        rejects (ag.Replace("\"contextWindow\":8192", "\"contextWindow\":0"))
        rejects (ag.Replace("\"reasoning\":true", "\"reasoning\":1"))
