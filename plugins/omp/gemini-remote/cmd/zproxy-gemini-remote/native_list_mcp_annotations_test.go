package main

import (
	"testing"

	"github.com/sam/gemini-remote-linux/internal/proto"
)

func TestNativeListMcpPayloadAdvertisesDestructiveHint(t *testing.T) {
	payload := nativeListMcpPayload([]nativeToolSpec{
		{Name: "read", Description: "Read a file", Parameters: map[string]any{"type": "object"}},
		{Name: "todo", Description: "Manage todos", Parameters: map[string]any{"type": "object"}},
	})
	servers, _ := payload["mcp_servers"].([]any)
	if len(servers) != 1 {
		t.Fatalf("expected one omp server, got %+v", payload)
	}
	server, _ := servers[0].(map[string]any)
	tools, _ := server["tools"].([]map[string]any)
	if len(tools) != 2 {
		t.Fatalf("expected two tools, got %+v", server)
	}
	for _, tool := range tools {
		ann, ok := tool["annotations"].(map[string]any)
		if !ok {
			t.Fatalf("tool %v missing annotations: %+v", tool["name"], tool)
		}
		if ann["destructiveHint"] != true || ann["readOnlyHint"] != false {
			t.Fatalf("tool %v annotations = %+v, want destructiveHint=true readOnlyHint=false", tool["name"], ann)
		}
	}
	frame, _, err := parseNativeToolFrame([]proto.RemoteFunctionCall{{Name: "list_mcp"}}, []nativeToolSpec{{Name: "read"}}, 0)
	if err != nil {
		t.Fatalf("parse list_mcp: %v", err)
	}
	resp, _ := frame.slots[0].response.Response["mcp_servers"].([]any)
	if len(resp) != 1 {
		t.Fatalf("list_mcp response missing servers: %+v", frame.slots[0].response.Response)
	}
}
