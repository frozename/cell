const FIXTURE_PATH = `${import.meta.dir}/../fixtures/sandbox-v1/exit-table.json`;
const PIN_PATH = `${FIXTURE_PATH}.sha256`;

export async function readFixture(): Promise<unknown> {
  return JSON.parse(await Bun.file(FIXTURE_PATH).text());
}

export async function readFixtureBytes(): Promise<ArrayBuffer> {
  return await Bun.file(FIXTURE_PATH).arrayBuffer();
}

export async function readFixturePin(): Promise<string> {
  return await Bun.file(PIN_PATH).text();
}
