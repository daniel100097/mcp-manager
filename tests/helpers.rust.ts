import v014 from "./fixtures/rust-v0.14.sql" with { type: "text" };

export { v014 };
// Matches the synthetic Laravel ciphertext in both Rust fixtures.
export const fixtureKey = "base64:T0zL7LHE8bWa4hJaXYqJmNMPg0rvtMm+Fq64weiPdcs=";
