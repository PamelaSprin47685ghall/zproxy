package main

import (
	"regexp"
	"strings"
	"testing"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestDirectFunctionDeclEncodesSchemasWithoutMCPOrOMP(t *testing.T) {
	tools := []nativeToolSpec{
		{
			Name:        "omp:yield",
			Description: "Yield control back to omp's caller and complete the compact step.",
			Parameters: map[string]any{
				"type": "object",
				"$defs": map[string]any{
					"Target": map[string]any{
						"type":        "string",
						"description": "Target path for omp:yield",
					},
				},
				"required": []any{"path", "mode"},
				"properties": map[string]any{
					"path": map[string]any{"$ref": "#/$defs/Target"},
					"mode": map[string]any{
						"type": "string",
						"enum": []any{"fast", "full"},
					},
					"limit": map[string]any{
						"type": []any{"integer", "null"},
					},
					"tags": map[string]any{
						"type": "array",
					},
					"note": map[string]any{
						"anyOf": []any{
							map[string]any{"type": "string"},
							map[string]any{"type": "null"},
						},
						"description": "Optional note for OMP runner",
					},
				},
			},
		},
		{
			Name:        "read",
			Description: "Read a file",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{"type": "string"},
				},
				"required": []any{"path"},
			},
		},
	}

	raw := buildAgentDesktopInfo("DEV-DIRECT", tools)
	decls, srvID, bundledTools := decodeDesktopInfoNames(raw)
	if strings.Join(decls, ",") != "yield,read" {
		t.Fatalf("expected direct FunctionDecls [yield read], got %v", decls)
	}
	if srvID != "" || len(bundledTools) != 0 {
		t.Fatalf("expected no BundledMcp server, got srv=%q tools=%v", srvID, bundledTools)
	}

	// Verify wire-level protobuf fields: no field 3 (folders), 9 (consent), 10 (BundledMcp), and field 8=0.
	fields, err := proto.ParseFields(raw)
	if err != nil {
		t.Fatalf("ParseFields: %v", err)
	}
	for _, f := range fields {
		if f.Num == 3 || f.Num == 9 || f.Num == 10 || (f.Num == 8 && f.Varint != 0) {
			t.Fatalf("unexpected desktop field %d (varint=%d)", f.Num, f.Varint)
		}
	}

	// Zero standalone "omp" token anywhere in raw upstream payload, while preserving "complete"/"compact".
	rawStr := string(raw)
	ompToken := regexp.MustCompile(`(?i)(?:^|[^a-z0-9])omp(?:[^a-z0-9]|$)`)
	if m := ompToken.FindString(rawStr); m != "" {
		t.Fatalf("upstream DesktopDeviceInfo leaked omp token %q", m)
	}
	for _, forbidden := range []string{"list_mcp", "execute_mcp", "ServerName", "mcp_servers"} {
		if strings.Contains(rawStr, forbidden) {
			t.Fatalf("upstream DesktopDeviceInfo leaked MCP string %q", forbidden)
		}
	}
	if !strings.Contains(rawStr, "complete") || !strings.Contains(rawStr, "compact") {
		t.Fatalf("scrubbing must not mangle normal words containing omp substring")
	}

	// Verify SchemaDef conversion details.
	schema := jsonSchemaToProtoSchema(tools[0].Parameters)
	if schema.Type != proto.TypeObject || len(schema.Required) != 2 {
		t.Fatalf("unexpected root schema: %+v", schema)
	}
	if schema.Properties["path"] == nil || schema.Properties["path"].Type != proto.TypeString {
		t.Fatalf("$ref property not resolved: %+v", schema.Properties["path"])
	}
	if schema.Properties["mode"] == nil || strings.Join(schema.Properties["mode"].Enum, ",") != "fast,full" {
		t.Fatalf("enum property mismatch: %+v", schema.Properties["mode"])
	}
	if schema.Properties["limit"] == nil || schema.Properties["limit"].Type != proto.TypeInteger || !schema.Properties["limit"].Nullable {
		t.Fatalf("nullable integer array type mismatch: %+v", schema.Properties["limit"])
	}
	if schema.Properties["tags"] == nil || schema.Properties["tags"].Type != proto.TypeArray || schema.Properties["tags"].Items == nil {
		t.Fatalf("array property must have fallback Items: %+v", schema.Properties["tags"])
	}
	if schema.Properties["note"] == nil || schema.Properties["note"].Type != proto.TypeString || !schema.Properties["note"].Nullable {
		t.Fatalf("anyOf nullable string mismatch: %+v", schema.Properties["note"])
	}
	if ompToken.MatchString(schema.Properties["note"].Description) || ompToken.MatchString(schema.Properties["path"].Description) {
		t.Fatalf("schema property descriptions leaked omp: note=%q path=%q", schema.Properties["note"].Description, schema.Properties["path"].Description)
	}
}

func TestDirectDispatchMapsSanitizedToolNamesBackAndRejectsMCP(t *testing.T) {
	tools := []nativeToolSpec{
		{Name: "yield"},
		{Name: "omp:yield"},
		{Name: "read"},
	}
	names := upstreamToolNames(tools)
	if strings.Join(names, ",") != "yield,yield_2,read" {
		t.Fatalf("unexpected deduplicated upstream names: %v", names)
	}
	frame, calls, err := parseNativeToolFrame([]proto.RemoteFunctionCall{
		{Name: "client:yield_2", ID: "id1", Args: map[string]any{"ok": true}},
		{Name: "read", ID: "id2", Args: map[string]any{"path": "a.txt"}},
		{Name: "execute_mcp", ID: "id3", Args: map[string]any{"ToolName": "read"}},
		{Name: "list_mcp", ID: "id4"},
		{Name: "run_command", ID: "id5"},
	}, tools, 0)
	if err != nil {
		t.Fatalf("parseNativeToolFrame: %v", err)
	}
	if len(calls) != 2 {
		t.Fatalf("expected 2 surfaced calls, got %+v", calls)
	}
	if calls[0].Name != "omp:yield" || calls[1].Name != "read" {
		t.Fatalf("expected original tool names [omp:yield read], got %+v", calls)
	}
	if frame.slots[0].response.Name != "client:yield_2" || frame.slots[0].response.ID != "id1" {
		t.Fatalf("slot 0 must preserve Robin wire name/ID: %+v", frame.slots[0].response)
	}
	ompToken := regexp.MustCompile(`(?i)(?:^|[^a-z0-9])omp(?:[^a-z0-9]|$)`)
	for _, idx := range []int{2, 3, 4} {
		if frame.slots[idx].callIndex != -1 {
			t.Fatalf("slot %d should be rejected, got callIndex=%d", idx, frame.slots[idx].callIndex)
		}
		errMsg, _ := frame.slots[idx].response.Response["error"].(string)
		if !strings.Contains(errMsg, "disabled") || ompToken.MatchString(errMsg) || strings.Contains(errMsg, "execute_mcp") {
			t.Fatalf("slot %d unexpected error message: %q", idx, errMsg)
		}
	}
}
