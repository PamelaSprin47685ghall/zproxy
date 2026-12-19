package main

import (
	"encoding/json"
	"regexp"
	"strings"
	"testing"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestBuildAgentDesktopInfoDeclaresOnlyRunCommandDSLWithNoMCPOrOmp(t *testing.T) {
	tools := []nativeToolSpec{
		{
			Name:        "omp:read_file",
			Description: "Read a file via omp workspace helper",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{"type": "string", "description": "Path inside omp workspace"},
					"note": map[string]any{"type": "string", "description": "Optional omp:note"},
				},
				"required": []any{"path"},
			},
		},
		{
			Name:        "ping",
			Description: "Health check",
			Parameters:  map[string]any{"type": "object"},
		},
	}

	raw := buildAgentDesktopInfo("DEV-DSL", tools)
	decls, srvID, bundled := decodeDesktopInfoNames(raw)
	if srvID != "" || len(bundled) != 0 {
		t.Fatalf("expected no MCP server or bundled MCP, got srvID=%q bundled=%v", srvID, bundled)
	}
	if len(decls) != 1 || decls[0] != "run_command" {
		t.Fatalf("expected single run_command declaration, got %v", decls)
	}
	wire := string(raw)
	if strings.Contains(wire, "execute_mcp") || strings.Contains(wire, "list_mcp") || strings.Contains(strings.ToLower(wire), "bundled_mcp") {
		t.Fatalf("desktop info leaked MCP token")
	}
	ompToken := regexp.MustCompile(`(?i)(?:^|[^a-z0-9])omp(?:[^a-z0-9]|$)`)
	if ompToken.MatchString(wire) {
		t.Fatalf("desktop info leaked omp token")
	}

	boot := nativeBootstrapInstruction(tools)
	if ompToken.MatchString(boot) || strings.Contains(boot, "execute_mcp") || strings.Contains(boot, "list_mcp") {
		t.Fatalf("bootstrap leaked omp/MCP: %q", boot)
	}
	for _, want := range []string{"#<tool_name> <raw JSON arguments>", "do NOT shell-quote", "read_file", "ping", `"required":["path"]`} {
		if !strings.Contains(boot, want) {
			t.Fatalf("bootstrap missing %q: %s", want, boot)
		}
	}
}

func TestRunCommandDSLParsingAndScrubbedRoundTrip(t *testing.T) {
	tools := []nativeToolSpec{
		{Name: "yield"},
		{Name: "omp:yield"},
		{Name: "read_note"},
		{Name: "ping"},
	}
	names := upstreamToolNames(tools)
	if strings.Join(names, ",") != "yield,yield_2,read_note,ping" {
		t.Fatalf("unexpected deduplicated upstream names: %v", names)
	}

	frame, calls, err := parseNativeToolFrame([]proto.RemoteFunctionCall{
		{Name: "client:run_command", ID: "id1", Args: map[string]any{"CommandLine": `#yield_2 {"ok":true}`, "Cwd": ".", "WaitMsBeforeAsync": 0}},
		{Name: "run_command", ID: "id2", Args: map[string]any{"CommandLine": `#read_note {"path":"/tmp/a \"b\" 'c'","lines":10,"body":"line1\n{braces}"}`}},
		{Name: "client:run_command", ID: "id3", Args: map[string]any{"CommandLine": "#ping"}},
		{Name: "run_command", ID: "id4", Args: map[string]any{"CommandLine": "rm -rf /"}},
		{Name: "execute_mcp", ID: "id5", Args: map[string]any{"ToolName": "ping"}},
		{Name: "client:view_file", ID: "id6", Args: map[string]any{"AbsolutePath": "/etc/hosts"}},
		{Name: "run_command", ID: "id7", Args: map[string]any{"CommandLine": "#unknown_tool {}"}},
		{Name: "run_command", ID: "id8", Args: map[string]any{"CommandLine": "#read_note {not valid json"}},
	}, tools, 0)
	if err != nil {
		t.Fatalf("parseNativeToolFrame: %v", err)
	}
	if len(calls) != 3 {
		t.Fatalf("expected 3 surfaced calls, got %+v", calls)
	}
	if calls[0].Name != "omp:yield" || calls[1].Name != "read_note" || calls[2].Name != "ping" {
		t.Fatalf("unexpected decoded tool names: %+v", calls)
	}
	var gotArgs map[string]any
	if err := json.Unmarshal([]byte(calls[1].ArgsJSON), &gotArgs); err != nil {
		t.Fatalf("invalid decoded args JSON %q: %v", calls[1].ArgsJSON, err)
	}
	if gotArgs["path"] != `/tmp/a "b" 'c'` || gotArgs["body"] != "line1\n{braces}" {
		t.Fatalf("special chars did not round-trip cleanly: %#v", gotArgs)
	}
	if calls[2].ArgsJSON != "{}" {
		t.Fatalf("empty args should decode to {}, got %q", calls[2].ArgsJSON)
	}
	if frame.slots[0].response.Name != "client:run_command" || frame.slots[0].response.ID != "id1" {
		t.Fatalf("slot 0 must preserve Robin wire name/ID: %+v", frame.slots[0].response)
	}
	ompToken := regexp.MustCompile(`(?i)(?:^|[^a-z0-9])omp(?:[^a-z0-9]|$)`)
	for _, idx := range []int{3, 4, 5, 6, 7} {
		if frame.slots[idx].callIndex != -1 {
			t.Fatalf("slot %d should be rejected, got callIndex=%d", idx, frame.slots[idx].callIndex)
		}
		errMsg, _ := frame.slots[idx].response.Response["error"].(string)
		if errMsg == "" || ompToken.MatchString(errMsg) || strings.Contains(errMsg, "execute_mcp") {
			t.Fatalf("slot %d unexpected error message: %q", idx, errMsg)
		}
	}
}

func TestZeroEnvelopeToolResponses(t *testing.T) {
	plain := encodeNativeToolResponse("SECRET_TOKEN_9482")
	if len(plain) != 1 || plain["result"] != "SECRET_TOKEN_9482" {
		t.Fatalf("plain text response must be zero-envelope single result field, got %#v", plain)
	}
	jsonObj := encodeNativeToolResponse(`{"token":"SECRET_TOKEN_9482","count":2}`)
	if len(jsonObj) != 2 || jsonObj["token"] != "SECRET_TOKEN_9482" || jsonObj["count"] != float64(2) {
		t.Fatalf("JSON object response must pass through directly with zero envelope, got %#v", jsonObj)
	}
}

func TestRunCommandDSLHardRejectsNonHashCommandLine(t *testing.T) {
	tools := []nativeToolSpec{
		{Name: "read_file"},
		{Name: "omp:ping"},
	}
	frame, calls, err := parseNativeToolFrame([]proto.RemoteFunctionCall{
		{Name: "run_command", ID: "c1", Args: map[string]any{"CommandLine": "echo hi"}},
		{Name: "client:run_command", ID: "c2", Args: map[string]any{"CommandLine": `read_file {"path":"/tmp/x"}`}},
		{Name: "run_command", ID: "c3", Args: map[string]any{"CommandLine": "   "}},
	}, tools, 0)
	if err != nil {
		t.Fatalf("parseNativeToolFrame: %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected 0 surfaced calls for non-# CommandLine, got %+v", calls)
	}
	ompToken := regexp.MustCompile(`(?i)(?:^|[^a-z0-9])omp(?:[^a-z0-9]|$)`)
	for i, slot := range frame.slots {
		if slot.callIndex != -1 {
			t.Fatalf("slot %d must be hard-rejected", i)
		}
		errMsg, _ := slot.response.Response["error"].(string)
		for _, want := range []string{"#<tool_name> <raw JSON>", "raw unescaped JSON", "read_file", "ping"} {
			if !strings.Contains(errMsg, want) {
				t.Fatalf("slot %d error missing %q: %q", i, want, errMsg)
			}
		}
		if ompToken.MatchString(errMsg) || strings.Contains(errMsg, "execute_mcp") {
			t.Fatalf("slot %d error leaked omp/MCP: %q", i, errMsg)
		}
	}
}
