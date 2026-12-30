import { describe, expect, it } from "vitest";
import { isBlockedIp, isBlockedIpv4, publicUrlError } from "../src/proxy/urls.js";

describe("callback URL guards", () => {
  it("blocks private IPv4 literals", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1"]) {
      expect(isBlockedIpv4(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "93.184.216.34", "203.0.113.7"]) {
      expect(isBlockedIpv4(ip), ip).toBe(false);
    }
  });

  it("blocks non-public IPs of either family", () => {
    for (const ip of ["::1", "::", "fe80::1", "fec0::1", "fc00::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
      expect(isBlockedIp(ip), ip).toBe(true);
    }
    for (const ip of ["2001:db8::1", "2606:4700:4700::1111", "8.8.8.8", "example.com"]) {
      expect(isBlockedIp(ip), ip).toBe(false);
    }
  });

  it("rejects non-http schemes, localhost, and literal private hosts", () => {
    expect(publicUrlError("ftp://example.com/x")).not.toBeNull();
    expect(publicUrlError("http://localhost:3000/x")).not.toBeNull();
    expect(publicUrlError("http://169.254.169.254/latest")).not.toBeNull();
    expect(publicUrlError("http://[::1]/x")).not.toBeNull();
    expect(publicUrlError("not a url")).not.toBeNull();
    expect(publicUrlError("https://tenant.example.com/in")).toBeNull();
  });
});
