import { Option, Schema } from "effect";
import { VehicleError } from "../lib/responses";

const HyundaiError = Schema.Struct({
  errorMessage: Schema.optional(Schema.NullOr(Schema.String)),
  errorSubMessage: Schema.optional(Schema.NullOr(Schema.String)),
  errorSubCode: Schema.optional(Schema.NullOr(Schema.String)),
});

// bluelinky has already parsed some bodies; the rest arrive as JSON text
const decodeBody = Schema.decodeUnknownOption(Schema.Union([HyundaiError, Schema.fromJsonString(HyundaiError)]));

// A 2xx here means an unreadable body rather than a rejection, so it is left to the thrown message
const HttpFailure = Schema.Struct({
  statusCode: Schema.Number.check(Schema.isGreaterThanOrEqualTo(300)),
  body: Schema.optional(Schema.Unknown),
});

// bluelinky wraps HTTP errors, keeping the original (with Hyundai's response) in `source`
const decodeWrappedFailure = Schema.decodeUnknownOption(Schema.Struct({ source: HttpFailure }));

/** Builds an error from a response Hyundai sent to say no. */
export const fromRejection = (status: number, body: unknown): VehicleError => {
  const details = Option.getOrUndefined(decodeBody(body));
  const rawBody = typeof body === "string" ? body.trim() : JSON.stringify(body);
  return new VehicleError({
    message: details?.errorMessage || details?.errorSubMessage || rawBody || `Hyundai returned HTTP ${status}`,
    status,
    ...(details?.errorSubCode && { code: details.errorSubCode }),
  });
};

/** Builds an error from anything thrown by bluelinky or the HTTP client. */
export const fromThrown = (thrown: unknown): VehicleError =>
  Option.match(decodeWrappedFailure(thrown), {
    onSome: ({ source }) => fromRejection(source.statusCode, source.body),
    onNone: () => new VehicleError({ message: thrown instanceof Error ? thrown.message : String(thrown) }),
  });

/** No response, a request timeout, or a server-side failure. Other rejections won't change on a second attempt. */
export const isTemporary = ({ status }: VehicleError) => status === undefined || status === 408 || status >= 500;
