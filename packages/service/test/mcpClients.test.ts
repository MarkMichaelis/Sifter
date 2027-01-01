import { describe, expect, it } from "vitest";
import { fetchDocument, isPublicAddress, mayRedirectTo, McpClients, metadataUrl } from "../src/mcpClients.js";

const ID = "https://app.example/client.json";
const clients = (document: unknown) => new McpClients(async () => JSON.stringify(document));

describe("an app's metadata document", () => {
  it.each(["http://app.example/c", "https://app.example/", "https://app.example", "https://user@app.example/c", "https://app.example:8443/c", "https://app.example/c#x", "https://app.example/a/../c", "https://127.0.0.1/c", "https://[::1]/c", "https://metadata/c", "app"])("isn't fetched from %s", (id) => {
    expect(metadataUrl(id)).toBeUndefined();
  });

  it("is never fetched from an address that isn't public", () => {
    const v4 = ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"];
    const v6 = ["::1", "::", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::1", "ff02::1"];
    for (const address of v4) expect(isPublicAddress({ address, family: 4 }), address).toBe(false);
    for (const address of v6) expect(isPublicAddress({ address, family: 6 }), address).toBe(false);
    expect(isPublicAddress({ address: "8.8.8.8", family: 4 })).toBe(true);
    expect(isPublicAddress({ address: "2607:f8b0::1", family: 6 })).toBe(true);
  });

  it("isn't fetched from a name that leads to this machine", async () => {
    await expect(fetchDocument(new URL("https://localhost/client.json"))).rejects.toThrow("isn't a public one");
  });

  it("must be about the app itself, and may not ask for a secret", async () => {
    await expect(clients({ client_id: "https://app.example/other.json", redirect_uris: ["https://app.example/cb"] }).get(ID)).rejects.toThrow("another app");
    await expect(clients({ client_id: ID, redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "private_key_jwt" }).get(ID)).rejects.toThrow("doesn't offer");
    await expect(clients("nonsense").get(ID)).rejects.toThrow("couldn't read");
  });

  it("gives a name on one line, without characters that reorder text, or the host when it has none", async () => {
    expect((await clients({ client_id: ID, client_name: "Good\u202E\n App", redirect_uris: ["https://app.example/cb"] }).get(ID)).name).toBe("Good App");
    expect((await clients({ client_id: ID, redirect_uris: ["https://app.example/cb"] }).get(ID)).name).toBe("app.example");
  });

  it("names the only addresses an answer goes to", () => {
    const client = { id: ID, name: "App", redirectUris: ["https://app.example/cb", "http://127.0.0.1/cb", "myapp://cb", "http://plain.example/cb"] };
    for (const uri of ["https://app.example/cb", "http://127.0.0.1:5000/cb"]) expect(mayRedirectTo(client, uri), uri).toBe(true);
    for (const uri of ["https://app.example/cb?x=1", "https://app.example:8443/cb", "http://127.0.0.1:5000/other", "http://localhost:5000/cb", "myapp://cb", "http://plain.example/cb", "http://127.0.0.1@evil.example/cb", "nonsense"]) expect(mayRedirectTo(client, uri), uri).toBe(false);
  });
});
