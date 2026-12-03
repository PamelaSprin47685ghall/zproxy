import unittest
import importlib.util
from pathlib import Path

spec = importlib.util.spec_from_file_location("bridge_worker", Path(__file__).with_name("worker.py"))
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)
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


class BridgeRetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_retry_nudge_and_ownership(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []

            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = ({'content': 'bare'} if data['attempt'] == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup' if self.name == 'lookup' else 'respond', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})

        for name, options, injected in [('lookup', {}, True), ('respond', {}, False),
                                        ('lookup', {'injectRespondTool': False}, False)]:
            with self.subTest(name=name, options=options):
                peer = Peer()
                peer.name = name
                body = {'messages': [{'role': 'user', 'content': 'hi'}], 'tools': [
                    {'type': 'function', 'function': {'name': name, 'parameters': {'type': 'object', 'properties': {}}}}]}
                await worker.execute_request(peer, 'id', body, options)
                first, second, result = peer.sent
                nudge = second['body']['messages'][-1]['content']
                if injected:
                    self.assertIn('call respond with your final message to end the turn', nudge)
                    self.assertIn('call the appropriate tool', nudge)
                    self.assertIn('Do not call ask', nudge)
                    description = next(t['function']['description'] for t in first['body']['tools'] if t['function']['name'] == 'respond')
                    self.assertIn('end the turn', description)
                else:
                    self.assertEqual(nudge, worker.retry_nudge(''))
                self.assertEqual(result['response']['choices'][0]['message']['tool_calls'][0]['function']['name'], name)


if __name__ == "__main__":
    unittest.main()
