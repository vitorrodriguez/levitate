/**
 * Fake agent for the lab, in place of `agy`. It thinks nothing: sends each of the person's messages to the
 * test and writes to the output, as it arrives, whatever the test answers.
 *
 * The format is agy's `stream-json`, so the daemon and the panel do not notice the difference.
 */
import readline from 'node:readline';

const url = process.env.LEVITATE_FAKE_AGENT;
if (!url) {
  console.error('LEVITATE_FAKE_AGENT is not set: this agent only exists inside a test.');
  process.exit(2);
}

if (process.argv.includes('models')) {
  process.stdout.write('modelo-de-teste\tModelo de teste\n');
  process.exit(0);
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { message } = JSON.parse(line);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The test uses the tools in place of the agent, so it needs the proof that it is the panel's.
    body: JSON.stringify({ sessionId: process.env.LEVITATE_SESSION_ID, panelKey: process.env.LEVITATE_PANEL_KEY, prompt: message.content }),
  });
  for await (const chunk of res.body) process.stdout.write(chunk);
}
