export const textBody = 'hello world';
export const jsonBody = { message: 'hello world' };
export const postBody = { name: 'Bun', count: 7 };
export const sqlQuery = 'select $1::integer as value';
export const redisKey = 'platform-bun-bench';
export const redisValue = 'platform-bun';

export const scenarios = {
  text: { path: '/text', type: 'text/plain', body: textBody, status: 200 },
  json: { path: '/json', type: 'application/json', body: JSON.stringify(jsonBody), status: 200 },
  params: { path: '/params/7?q=bench', type: 'application/json', body: '{"id":"7","q":"bench"}', status: 200 },
  post: { path: '/post', type: 'application/json', body: JSON.stringify(postBody), status: 201, input: JSON.stringify(postBody) },
  validated: { path: '/validated', type: 'application/json', body: JSON.stringify(postBody), status: 201, input: JSON.stringify(postBody) },
  chain: { path: '/chain', type: 'application/json', body: '{"message":"hello world","intercepted":true}', status: 200, header: 'middleware' },
  sql: { path: '/sql', type: 'application/json', body: '{"value":7}', status: 200 },
  redis: { path: '/redis', type: 'application/json', body: JSON.stringify({ value: redisValue }), status: 200 },
  ws: { path: '/text', type: 'text/plain', body: textBody, status: 200 },
};

export type Scenario = keyof typeof scenarios;
export type WsMode = 'native' | 'loop' | 'socket.io';
export const wsPath = '/fanout';
export const wsTopic = 'room';
export const subscriberCount = 1000;
export const payloadBytes = 256;
