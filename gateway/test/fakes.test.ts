import { expect, test } from 'vitest';
import { FakeClock, FakeDrive, FakeGovernor, FakeIds } from './fakes/services';

test('fake Drive isolates credentials and supports byte ranges and injected failures', async () => {
  const clock = new FakeClock();
  const drive = new FakeDrive(clock, new FakeIds());
  const token = { accessToken: 'synthetic-a', expiresAt: clock.now() + 3600_000 };
  const other = { ...token, accessToken: 'synthetic-b' };
  drive.authorize(token, 'a');
  drive.authorize(other, 'b');
  const { id } = drive.seed('a', 'library.json', new Uint8Array([1, 2, 3]));
  expect(await drive.listAppData(other)).toEqual([]);
  await expect(drive.download(other, id)).rejects.toThrow('not found');
  drive.failNext('download');
  await expect(drive.download(token, id)).rejects.toThrow('Synthetic Drive failure');
  const result = await drive.download(token, id, { start: 1, end: 2 });
  expect(new Uint8Array(await new Response(result).arrayBuffer())).toEqual(new Uint8Array([2, 3]));
});

test('fake governor records reports and returns the configured level', async () => {
  const governor = new FakeGovernor();
  governor.setLevel(3, 'defer');
  await expect(governor.report(3, { driveUnits: 12, egressBytes: 50 })).resolves.toBe('defer');
  expect(governor.reports).toEqual([{ shard: 3, driveUnits: 12, egressBytes: 50 }]);
  await expect(governor.level(4)).resolves.toBe('normal');
});
