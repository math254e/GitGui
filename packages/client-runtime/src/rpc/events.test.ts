import { expect, it } from "@effect/vitest";
import { OrderedEventBus } from "./events.ts";

it("keeps a replacement event listener when an old disposer runs twice", () => {
  const bus = new OrderedEventBus();
  const received: number[] = [];
  const event = { type: "event", event: "repository.changed", payload: {} } as const;
  const dispose = bus.on(event.event, () => {});
  dispose();
  const replacement = bus.on(event.event, (message) => received.push(message.sequence));
  bus.accept({ ...event, sequence: 1 });
  dispose();
  bus.accept({ ...event, sequence: 2 });
  replacement();
  bus.accept({ ...event, sequence: 3 });
  expect(received).toEqual([1, 2]);
});
