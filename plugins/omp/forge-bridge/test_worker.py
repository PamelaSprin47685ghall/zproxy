import unittest
from forge.clients.base import decode_tool_args
from forge.core.workflow import TextResponse, ToolCall
from forge.guardrails import ResponseValidator


class ForgeLibraryTests(unittest.TestCase):
    def test_validation(self):
        validator = ResponseValidator(["lookup"])
        self.assertEqual(validator.validate([ToolCall("other", {})]).nudge.kind, "unknown_tool")
        self.assertEqual(validator.validate([ToolCall("lookup", decode_tool_args("{"))]).nudge.kind, "tool_arg_validation")
        self.assertTrue(validator.validate(TextResponse("ordinary answer")).needs_retry)

    def test_rescue(self):
        validator = ResponseValidator(["lookup"])
        for text in ('```json\n{"name":"lookup","arguments":{"q":"a"}}\n```',
                     '[TOOL_CALLS] [{"name":"lookup","arguments":{"q":"a"}}]',
                     '<tool_call>{"name":"lookup","arguments":{"q":"a"}}</tool_call>'):
            with self.subTest(text=text):
                result = validator.validate(TextResponse(text))
                self.assertFalse(result.needs_retry)
                self.assertEqual(result.tool_calls[0].tool, "lookup")


if __name__ == "__main__":
    unittest.main()
