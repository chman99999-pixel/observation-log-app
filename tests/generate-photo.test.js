// api/generate.js 사진 모드(사진 1~2장 + 소제목 + 특이사항)의 입력 검증과 AI 요청 형식을 검사하는 테스트
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

const TEST_SECRET = 'test-jwt-secret';
process.env.JWT_SECRET = TEST_SECRET;
process.env.ANTHROPIC_API_KEY = 'test-key';

// Anthropic으로 가는 요청을 가로채 기록하고 정해 둔 응답을 돌려준다
let apiCalls = [];
let apiReply;
globalThis.fetch = async (url, init = {}) => {
  apiCalls.push({ url: String(url), body: JSON.parse(init.body) });
  return new Response(JSON.stringify(apiReply), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const { default: handler } = await import('../api/generate.js');

const TOKEN = jwt.sign({ id: 'u1', name: '선생님', role: 'user' }, TEST_SECRET, { expiresIn: '1h' });
const JPEG = '/9j/4AAQSkZJRgABAQAAAQABAAD' + 'A'.repeat(100); // JPEG 파일 시작(FF D8 FF)의 base64
const JPEG2 = '/9j/' + 'B'.repeat(100);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';

const photoBody = (over = {}) => ({
  mode: 'photo', images: [JPEG], title: '푸드송 알아보기', notes: '',
  needAction: false, model: 'haiku', tone: 'default', charCount: 140, includeExpertView: true,
  ...over,
});

const call = async (body, { token = TOKEN, reply } = {}) => {
  apiCalls = [];
  apiReply = reply || { content: [{ type: 'text', text: '관찰 내용' }], stop_reason: 'end_turn' };
  const req = { method: 'POST', body, headers: token ? { authorization: `Bearer ${token}` } : {} };
  const res = {
    statusCode: 200,
    body: undefined,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(data) { this.body = data; return this; },
    end() { return this; },
  };
  await handler(req, res);
  return res;
};

const sentText = () => apiCalls[0].body.messages[0].content.at(-1).text;

test('사진 모드는 로그인 토큰이 없으면 401이고 AI를 부르지 않는다', async () => {
  const res = await call(photoBody(), { token: null });
  assert.equal(res.statusCode, 401);
  assert.ok(res.body.error);
  assert.equal(apiCalls.length, 0);
});

test('사진 모드는 서명이 맞지 않는 토큰도 401', async () => {
  const res = await call(photoBody(), { token: jwt.sign({ id: 'u1' }, 'other-secret') });
  assert.equal(res.statusCode, 401);
  assert.equal(apiCalls.length, 0);
});

// [이름, 바꿀 입력, 오류 문구에 들어가야 할 말]
const INVALID = [
  ['사진 0장', { images: [] }, /사진/],
  ['사진 3장', { images: [JPEG, JPEG, JPEG] }, /사진/],
  ['사진 목록이 배열이 아님', { images: JPEG }, /사진/],
  ['사진 값이 글자가 아님', { images: [123] }, /사진/],
  ['JPEG가 아닌 사진', { images: [PNG] }, /사진/],
  ['1.5MB를 넘는 사진', { images: ['/9j/' + 'A'.repeat(1_500_000)] }, /사진/],
  ['소제목 없음', { title: undefined }, /소제목/],
  ['소제목이 빈칸뿐', { title: '   ' }, /소제목/],
  ['소제목이 글자가 아님', { title: 123 }, /소제목/],
  ['소제목 101자', { title: '가'.repeat(101) }, /소제목/],
  ['특이사항 501자', { notes: '가'.repeat(501) }, /특이사항/],
  ['특이사항이 글자가 아님', { notes: { text: '메모' } }, /특이사항/],
];
for (const [name, over, message] of INVALID) {
  test(`사진 모드 입력 검증 400 — ${name}`, async () => {
    const res = await call(photoBody(over));
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, message);
    assert.equal(apiCalls.length, 0);
  });
}

test('사진 모드 경계값 — 사진 2장, 소제목 100자, 특이사항 500자는 통과', async () => {
  const res = await call(photoBody({ images: [JPEG, JPEG2], title: '가'.repeat(100), notes: '나'.repeat(500) }));
  assert.equal(res.statusCode, 200);
  assert.equal(apiCalls.length, 1);
});

test('사진 2장 요청은 사진을 먼저, 지시문을 나중에 담아 보낸다', async () => {
  const res = await call(photoBody({
    images: [JPEG, JPEG2],
    title: '  푸드송 알아보기  ',
    notes: ' 가사 카드를 고를 때 도움을 받음 ',
  }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { result: '관찰 내용' });
  assert.equal(apiCalls.length, 1);

  const sent = apiCalls[0].body;
  assert.equal(apiCalls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(sent.model, 'claude-haiku-5-5');
  assert.equal(sent.max_tokens, 4000);
  assert.deepEqual(sent.output_config, { effort: 'low' });
  assert.equal(sent.messages.length, 1);

  const content = sent.messages[0].content;
  assert.equal(content.length, 3);
  assert.deepEqual(content[0], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG } });
  assert.deepEqual(content[1], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: JPEG2 } });
  assert.equal(content[2].type, 'text');

  const text = content[2].text;
  assert.match(text, /\*\*프로그램 소제목:\*\*\n푸드송 알아보기\n/);
  assert.match(text, /\*\*특이사항:\*\*\n가사 카드를 고를 때 도움을 받음\n/);
  assert.match(text, /사진 작성 규칙/);
  // 소제목을 그대로 활동명 자리에 넣으면 기호가 섞인 제목이 문장에 그대로 들어가 어색하므로, 자연스러운 문장으로 풀어 쓰게 한다
  assert.match(text, /그대로 옮겨 붙이지 말고/);
  assert.doesNotMatch(text, /활동명에는 프로그램 소제목을 씁니다/);
  // 일지에 '사진에는 ~이 보이지 않았습니다', '특이사항은 없었습니다' 같은 입력 자료 이야기가 들어가지 않게 한다
  assert.match(text, /입력 자료 자체는 일지에 쓰지 마세요/);
  assert.doesNotMatch(text, /입력된 활동 내용/);
  assert.doesNotMatch(text, /undefined|null/);
});

test('소제목 앞에 붙은 장소 이름은 "~에서"로 풀어 쓰게 한다', async () => {
  // '국립생태원-열대기후 전시관람 및 체험'의 '국립생태원'처럼 앞말이 활동한 장소일 때가 있어, 도구·활동 분류와 함께 장소를 푸는 법도 알려 준다
  await call(photoBody({ title: '국립생태원-열대기후 전시관람 및 체험' }));
  const text = sentText();
  assert.match(text, /활동한 장소·기관 이름이면 '~에서'로/);
  assert.match(text, /도구·앱 이름이면 '~를 이용해서'로/);
  assert.match(text, /활동 분류면 '~ 활동으로'/);
  assert.match(text, /\*\*프로그램 소제목:\*\*\n국립생태원-열대기후 전시관람 및 체험\n/);
});

test('사진 모드는 소제목·특이사항을 중심으로 쓰고 사진은 참고만 하게 한다', async () => {
  // 사진 속 장면(배경, 손 위치, 시선 등)을 자세히 풀어 쓰면 소제목과 동떨어진 이상한 내용이 나와, 사진은 보조 자료로만 쓰게 한다
  await call(photoBody());
  const text = sentText();
  assert.match(text, /소제목과 특이사항을 중심으로, 첨부한 활동 사진은 참고만/);
  assert.match(text, /사진 속 장면을 자세히 묘사하지 마세요/);
  assert.match(text, /글자 수를 채우려고 사진 속 모습을 늘어놓거나, 입력에 없는 사람\(관찰자 등\)·행동·평가나 앞뒤 상황을 지어내지 마세요/);
  assert.match(text, /사진 속 장소·활동이 소제목과 다르게 보이면 사진 내용은 쓰지 말고/);
  assert.match(text, /사진 속 모습을 '~을 마친 뒤에도'처럼 활동이 끝난 뒤의 일로 옮겨 쓰지 마세요/);
  assert.doesNotMatch(text, /첨부한 활동 사진과 아래 프로그램 소제목·특이사항을 바탕으로/);
});

test('특이사항을 비우면 (없음)으로 보낸다', async () => {
  for (const notes of ['', '   ', undefined, null]) {
    const res = await call(photoBody({ notes }));
    assert.equal(res.statusCode, 200, `notes=${JSON.stringify(notes)}`);
    assert.match(sentText(), /\*\*특이사항:\*\*\n\(없음\)\n/);
  }
});

test('사진 모드에서도 관리자 설정 모델(sonnet)과 처리사항·글자 수 옵션이 적용된다', async () => {
  await call(photoBody({ model: 'sonnet', needAction: true, charCount: 160 }));
  assert.equal(apiCalls[0].body.model, 'claude-sonnet-5-5');
  const text = sentText();
  assert.match(text, /처리사항을 반드시 포함/);
  assert.match(text, /관찰일지: 160자 내외/);
});

test('생동감 서술형은 특이사항에 적힌 말만 인용하도록 보정한다', async () => {
  await call(photoBody({ tone: 'vivid' }));
  assert.match(sentText(), /직접 인용은 특이사항에 이용자가 실제로 한 말이 적혀 있을 때만/);
  assert.match(sentText(), /생동감은 사진 속 장면 묘사가 아니라 활동 흐름으로/);
});

test('수행 중심형은 도움 표현을 특이사항·사진 근거로만 쓰도록 보정한다', async () => {
  await call(photoBody({ tone: 'support' }));
  assert.match(sentText(), /'도움을 받아'·'관찰자와 함께'·'설명을 듣고'는 특이사항에 적혀 있거나 사진에 분명히 보일 때만/);
});

test('기본 말투에는 보정 문구가 붙지 않고, 상세 관찰형은 사진 대신 특이사항을 자세히 쓰도록 보정한다', async () => {
  await call(photoBody({ tone: 'default' }));
  assert.doesNotMatch(sentText(), /직접 인용은 특이사항에|'도움을 받아'·'관찰자와 함께'|상세 관찰형 보정/);
  await call(photoBody({ tone: 'detailed' }));
  assert.match(sentText(), /상세 관찰형 보정: 자세히 풀어 쓰는 대상은 특이사항에 적힌 행동입니다/);
  assert.doesNotMatch(sentText(), /직접 인용은 특이사항에|'도움을 받아'·'관찰자와 함께'/);
});

test('사진 모드에서 AI가 거절하면 사진 안내가 담긴 500', async () => {
  const res = await call(photoBody(), { reply: { content: [], stop_reason: 'refusal' } });
  assert.equal(res.statusCode, 500);
  assert.match(res.body.error, /사진/);
});

test('메모 모드(기존)는 토큰 없이도 되고, 지시문 하나만 글자로 보낸다', async () => {
  const res = await call({ activity: '오이를 썰었어', tone: 'default' }, { token: null });
  assert.equal(res.statusCode, 200);
  const content = apiCalls[0].body.messages[0].content;
  assert.equal(typeof content, 'string');
  assert.match(content, /\*\*입력된 활동 내용:\*\*\n오이를 썰었어\n/);
  assert.doesNotMatch(content, /사진/);
});
