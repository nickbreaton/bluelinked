import { expect, it } from "vitest";
import { fromRejection, fromThrown } from "./vehicleErrors";

const details = { errorCode: 502, errorSubCode: "HT_534", errorMessage: "Please try again later." };

it.each([
  ["JSON text", JSON.stringify(details), { message: "Please try again later.", code: "HT_534" }],
  ["a parsed body", details, { message: "Please try again later.", code: "HT_534" }],
  ["only a sub-message", { errorMessage: null, errorSubMessage: "Sub" }, { message: "Sub" }],
  ["unrecognized JSON", '{"fault":"x"}', { message: '{"fault":"x"}' }],
  ["plain text", "Bad Gateway", { message: "Bad Gateway" }],
  ["an empty body", "", { message: "Hyundai returned HTTP 502" }],
  ["no body", undefined, { message: "Hyundai returned HTTP 502" }],
])("describes a rejection with %s", (_, body, expected) => {
  const { message, status, code } = fromRejection(502, body);
  expect({ message, status, code }).toEqual({ status: 502, code: undefined, ...expected });
});

it("reads Hyundai's response from a wrapped class instance", () => {
  const source = Object.assign(new Error("Response code 401"), { statusCode: 401, body: details });
  expect(fromThrown(Object.assign(new Error("wrapped"), { source }))).toMatchObject({
    message: "Please try again later.",
    status: 401,
  });
});

it("falls back to the thrown message", () => {
  const source = Object.assign(new Error("parse"), { statusCode: 200 });
  expect(fromThrown(Object.assign(new Error("Parsing error"), { source })).message).toBe("Parsing error");
  expect(fromThrown(new Error("ECONNRESET")).status).toBeUndefined();
  expect(fromThrown("Failed to get location!").message).toBe("Failed to get location!");
});
