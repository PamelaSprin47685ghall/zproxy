package main

import (
	"strings"
	"testing"
)

// Exact cumulative DisplayText snapshots captured from Robin ProcessQuery
// frames on the gemini-helium $$ math repro (HKG0, 2026-12-28). Snapshot 2
// ends with the un-reflowed "\uff1a  $$f(-x)"; snapshot 3 re-flows those two
// spaces into a blank line and completes the formula.
func TestCumulativeSnapshotDeltaDisplayMathReflow(t *testing.T) {
	cases := []struct {
		name      string
		snapshots []string
		want      string
	}{
		{
			name: "run3 reflow at $$f(-x)",
			snapshots: []string{
				"\u5076\u51fd\u6570\u662f\u6307",
				"\u5076\u51fd\u6570\u662f\u6307\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u5b9a\u4e49\u57df\u5185\u4efb\u610f\u81ea\u53d8\u91cf $x$ \u90fd\u6ee1\u8db3\u4ee5\u4e0b\u5173\u7cfb\u5f0f\u7684\u51fd\u6570\uff1a  $$f(-x)",
				"\u5076\u51fd\u6570\u662f\u6307\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u5b9a\u4e49\u57df\u5185\u4efb\u610f\u81ea\u53d8\u91cf $x$ \u90fd\u6ee1\u8db3\u4ee5\u4e0b\u5173\u7cfb\u5f0f\u7684\u51fd\u6570\uff1a\n\n$$f(-x) = f(x)$$",
				"\u5076\u51fd\u6570\u662f\u6307\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u5b9a\u4e49\u57df\u5185\u4efb\u610f\u81ea\u53d8\u91cf $x$ \u90fd\u6ee1\u8db3\u4ee5\u4e0b\u5173\u7cfb\u5f0f\u7684\u51fd\u6570\uff1a\n\n$$f(-x) = f(x)$$",
			},
			want: "\u5076\u51fd\u6570\u662f\u6307\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u5b9a\u4e49\u57df\u5185\u4efb\u610f\u81ea\u53d8\u91cf $x$ \u90fd\u6ee1\u8db3\u4ee5\u4e0b\u5173\u7cfb\u5f0f\u7684\u51fd\u6570\uff1a  $$f(-x) = f(x)$$",
		},
		{
			name: "run2 reflow at $$f(-x) =",
			snapshots: []string{
				"\u5982\u679c\u4e00\u4e2a",
				"\u5982\u679c\u4e00\u4e2a\u51fd\u6570\u7684\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u4e8e\u5b9a\u4e49\u57df\u5185\u7684\u4efb\u610f $x$\uff0c\u51fd\u6570\u503c\u5728\u53d6\u76f8\u53cd\u6570\u65f6",
				"\u5982\u679c\u4e00\u4e2a\u51fd\u6570\u7684\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u4e8e\u5b9a\u4e49\u57df\u5185\u7684\u4efb\u610f $x$\uff0c\u51fd\u6570\u503c\u5728\u53d6\u76f8\u53cd\u6570\u65f6\u90fd\u4fdd\u6301\u4e0d\u53d8\uff0c\u90a3\u4e48\u8fd9\u4e2a\u51fd\u6570\u5c31\u53eb\u505a\u5076\u51fd\u6570\uff0c\u5176\u6570\u5b66\u5b9a\u4e49\u5f0f\u4e3a\uff1a  $$f(-x) =",
				"\u5982\u679c\u4e00\u4e2a\u51fd\u6570\u7684\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u4e8e\u5b9a\u4e49\u57df\u5185\u7684\u4efb\u610f $x$\uff0c\u51fd\u6570\u503c\u5728\u53d6\u76f8\u53cd\u6570\u65f6\u90fd\u4fdd\u6301\u4e0d\u53d8\uff0c\u90a3\u4e48\u8fd9\u4e2a\u51fd\u6570\u5c31\u53eb\u505a\u5076\u51fd\u6570\uff0c\u5176\u6570\u5b66\u5b9a\u4e49\u5f0f\u4e3a\uff1a\n\n$$f(-x) = f(x)$$",
			},
			want: "\u5982\u679c\u4e00\u4e2a\u51fd\u6570\u7684\u5b9a\u4e49\u57df\u5173\u4e8e\u539f\u70b9\u5bf9\u79f0\uff0c\u4e14\u5bf9\u4e8e\u5b9a\u4e49\u57df\u5185\u7684\u4efb\u610f $x$\uff0c\u51fd\u6570\u503c\u5728\u53d6\u76f8\u53cd\u6570\u65f6\u90fd\u4fdd\u6301\u4e0d\u53d8\uff0c\u90a3\u4e48\u8fd9\u4e2a\u51fd\u6570\u5c31\u53eb\u505a\u5076\u51fd\u6570\uff0c\u5176\u6570\u5b66\u5b9a\u4e49\u5f0f\u4e3a\uff1a  $$f(-x) = f(x)$$",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prev := ""
			var emitted strings.Builder
			for _, cur := range tc.snapshots {
				if cur == "" {
					continue
				}
				delta, accepted := cumulativeSnapshotDelta(prev, cur)
				if accepted {
					prev = cur
					emitted.WriteString(delta)
				}
			}
			if got := emitted.String(); got != tc.want {
				t.Fatalf("emitted text mismatch\n got: %q\nwant: %q", got, tc.want)
			}
			if prev != tc.snapshots[len(tc.snapshots)-1] {
				t.Fatalf("baseline did not advance to final snapshot: %q", prev)
			}
		})
	}
}

func TestCumulativeSnapshotDeltaReflowWithoutNewContentAdvancesBaseline(t *testing.T) {
	prev := "\u7ed3\u679c\uff1a  $$a$$"
	reflowed := "\u7ed3\u679c\uff1a\n\n$$a$$"
	delta, accepted := cumulativeSnapshotDelta(prev, reflowed)
	if !accepted || delta != "" {
		t.Fatalf("pure whitespace reflow should be accepted with empty delta, got delta=%q accepted=%v", delta, accepted)
	}
	delta, accepted = cumulativeSnapshotDelta(reflowed, reflowed+"\n\n\u540e\u7eed")
	if !accepted || delta != "\n\n\u540e\u7eed" {
		t.Fatalf("continuation after reflow lost, got delta=%q accepted=%v", delta, accepted)
	}
}

func TestCumulativeSnapshotDeltaRejectsUnrelatedRewrite(t *testing.T) {
	if delta, accepted := cumulativeSnapshotDelta("abcdef ghijkl", "zzzzzz\n\nqrstuv wxyz"); accepted || delta != "" {
		t.Fatalf("unrelated snapshot must be rejected, got delta=%q accepted=%v", delta, accepted)
	}
	if delta, accepted := cumulativeSnapshotDelta("abc def", "abc def"); accepted || delta != "" {
		t.Fatalf("identical snapshot must not be accepted, got delta=%q accepted=%v", delta, accepted)
	}
	if delta, accepted := cumulativeSnapshotDelta("abc", "abcdef"); !accepted || delta != "def" {
		t.Fatalf("plain extension broken, got delta=%q accepted=%v", delta, accepted)
	}
}
