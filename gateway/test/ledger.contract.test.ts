import { ledgerContract } from './contract/ledger.contract';
import { FakeLedger } from './fakes/fake-ledger';
import { FakeClock, FakeIds, RecordingEventSink } from './fakes/services';

ledgerContract('in-memory ledger', () => {
  const clock = new FakeClock();
  const sink = new RecordingEventSink();
  const ledger = new FakeLedger(clock, new FakeIds(), sink);
  return {
    ledger,
    now: () => clock.now(),
    advance: (ms) => clock.advance(ms),
    setEnabled: (key, enabled) => ledger.setEnabled(key, enabled),
    failNextSend: () => sink.failNext(),
    sent: () => sink.messages,
    nextWake: (rk) => ledger.nextWake(rk),
  };
});
