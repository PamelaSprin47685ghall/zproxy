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
    async def test_realistic_schemas_and_retry_preserve_tools(self):
        class Peer:
            def __init__(self):
                self.clients, self.tasks, self.sent = {}, {}, []

            async def send(self, data):
                self.sent.append(data)
                if data['type'] == 'infer':
                    message = ({'content': 'bare'} if data['attempt'] == 1 else
                               {'tool_calls': [{'function': {'name': 'lookup', 'arguments': '{}'}}]})
                    self.clients['id'].pending.set_result({'choices': [{'message': message}]})

        for schema in [None, {'type': 'object', 'properties': {
                'model_config': {'type': ['string', 'null']},
                'nested': {'anyOf': [{'type': 'object', 'properties': {'items': {'oneOf': [{'type': 'string'}, {'type': 'null'}]}}}, {'type': 'null'}]}}}]:
            with self.subTest(schema=schema):
                tools = [{'type': 'function', 'function': {'name': 'lookup', 'parameters': schema}},
                         {'type': 'custom', 'name': 'other'}]
                body = {'model': 'muse-code/muse-ember-1.0', 'messages': [
                    {'role': 'developer', 'content': [{'type': 'text', 'text': 'rules'}]},
                    {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'a', 'type': 'function', 'function': {'name': 'lookup', 'arguments': '{}'}}]},
                    {'role': 'tool', 'tool_call_id': 'a', 'content': 'ok'},
                    {'role': 'user', 'content': 'hello'}], 'tools': tools,
                    'reasoning_effort': 'high', 'max_completion_tokens': 100, 'stream_options': {'include_usage': True}, 'extra': 1}
                peer = Peer()
                await worker.execute(peer, 'id', body, {})
                self.assertEqual([x['type'] for x in peer.sent], ['infer', 'infer', 'result'])
                self.assertEqual(peer.sent[0]['body']['messages'], body['messages'])
                self.assertEqual(peer.sent[1]['body']['tools'][:2], tools)
                self.assertEqual(peer.sent[1]['body']['messages'][0]['role'], 'system')
                self.assertEqual(peer.sent[1]['body']['reasoning_effort'], 'high')

    async def test_exception_diagnostic_is_sanitized(self):
        import contextlib
        import io
        class Peer:
            clients, tasks = {}, {}
            async def send(self, data):
                self.sent = data
        peer = Peer()
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            await worker.execute(peer, 'id', {'tools': [None], 'secret': 'secret-value'}, {})
        self.assertEqual(peer.sent['error'], 'Invalid Forge request.')
        self.assertIn('TypeError', stderr.getvalue())
        self.assertNotIn('secret-value', stderr.getvalue())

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
