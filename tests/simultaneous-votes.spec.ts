import { test, expect } from "@playwright/test";

const API_URL = "http://localhost:3001/api";

// Runs against a real Redis, unlike the unit tests
test("Keeps every vote sent at the same time", async ({ playwright }) => {
  const members = await Promise.all(
    Array.from({ length: 20 }, () => playwright.request.newContext()),
  );
  const created = await members[0].post(`${API_URL}/rooms`);
  const { code } = await created.json();
  const roomUrl = `${API_URL}/rooms/${code}`;

  const joined = await Promise.all(
    members.map((m, i) => m.post(`${roomUrl}/join`, { data: { name: `member-${i}` } })),
  );
  expect(joined.map((r) => r.status())).toEqual(Array(20).fill(200));

  const votes = await Promise.all(
    members.map((m) => m.post(`${roomUrl}/vote`, { data: { value: 5 } })),
  );
  expect(votes.map((r) => r.status())).toEqual(Array(20).fill(200));
  await members[0].post(`${roomUrl}/reveal`);

  // The first event of the stream is the state of the room
  const cookies = (await members[0].storageState()).cookies;
  const stream = await fetch(`${roomUrl}/events`, {
    headers: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; ") },
  });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let event = "";
  while (!event.includes("\n\n")) event += (await reader.read()).value;
  await reader.cancel();

  const state = JSON.parse(event.match(/^data: (.*)$/m)![1]);
  expect(state.members.map((m: { vote: number }) => m.vote)).toEqual(Array(20).fill(5));

  await Promise.all(members.map((m) => m.dispose()));
});
