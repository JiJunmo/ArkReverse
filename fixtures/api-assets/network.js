import http from '@ohos.net.http';
export function load(host) {
  const client = http.createHttp();
  client.request('https://api.example.test' + '/items', { method: http.RequestMethod.GET, extraData: { category: 'books' } });
  client.request('https://api.example.test/items', { method: 'POST' });
  client.request(host + '/dynamic');
  const unrelated = { request(value) { return value; } };
  unrelated.request('https://noise.example.test/');
}

export function overwritten() {
  const client = http.createHttp();
  client.request = (value) => value;
  client.request('https://overwritten.example.test/');
}
