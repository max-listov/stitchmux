import { expect, test } from 'bun:test';
import { imageMatcher } from '../src/agent/codex/toolImage.ts';

const view = (id: string) => ({
  type: 'event_msg',
  payload: {
    type: 'item_completed',
    turn_id: 't',
    item: { type: 'ImageView', id, path: '/arbitrary' },
  },
});
function result(ids: string[], urls: string[], extra = false) {
  const match = imageMatcher({ turnId: 't', itemId: 'b', offset: 0 });
  match({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } });
  const call = (id: string) =>
    match({
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'exec', call_id: id },
    });
  call('c');
  if (extra) call('other');
  for (const id of ids) match(view(id));
  return match({
    type: 'response_item',
    payload: {
      type: 'custom_tool_call_output',
      call_id: 'c',
      output: urls.map((image_url) => ({ type: 'input_image', image_url })),
    },
  });
}
test('a viewed image belongs to a unique batch, call and turn, never to the given path', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const jpg = 'data:image/jpeg;base64,/9j/';
  expect(result(['a', 'b'], [jpg, png])).toEqual({
    mediaType: 'image/png',
    base64: 'iVBORw0KGgo=',
  });
  expect(result(['a'], [png])).toBeNull();
  expect(result(['b'], [png, png])).toBeNull();
  expect(result(['b'], [png], true)).toBeNull();
  expect(result(['b'], ['file:///example'])).toBeNull();
  expect(result(['b'], ['data:image/svg+xml;base64,AA=='])).toBeNull();
});
