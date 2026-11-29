import { NextRequest } from "next/server";
import { afterEach, describe, expect, it } from "vitest";
import { proxy } from "./proxy";

/** The Authorization header a browser or curl sends: the UTF-8 bytes of "user:password" in base64. */
function basic(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

function status(authorization?: string): number {
  const request = new NextRequest("http://localhost:3000/api/chat", { headers: authorization ? { authorization } : {} });
  return proxy(request).status;
}

describe("the password gate", () => {
  afterEach(() => {
    delete process.env.TEJROUTER_PASSWORD;
  });

  it("lets everything through when no password is set", () => {
    expect(status()).toBe(200);
  });

  it("asks for the password and accepts only the right one", () => {
    process.env.TEJROUTER_PASSWORD = "s3cret:with-colon";
    expect(status()).toBe(401);
    expect(status(basic("anyone", "wrong"))).toBe(401);
    expect(status("Basic not-base64!")).toBe(401);
    expect(status(basic("anyone", "s3cret:with-colon"))).toBe(200);
  });

  it("accepts a password with characters outside ASCII", () => {
    process.env.TEJROUTER_PASSWORD = "pässwört-密码";
    expect(status(basic("anyone", "pässwört-密码"))).toBe(200);
    expect(status(basic("anyone", "passwort"))).toBe(401);
  });
});
