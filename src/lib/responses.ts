import { Schema } from "effect";

export class Result extends Schema.Struct({ status: Schema.Literals(["ok", "success"]) }) {
  static Neutral = Result.make({ status: "ok" });
  static Success = Result.make({ status: "success" });
}

// Errors

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "UnauthorizedError",
  {},
  { httpApiStatus: 401 },
) {}

export class VehicleError extends Schema.TaggedError<VehicleError>()(
  "VehicleError",
  {
    message: Schema.String,
    /** HTTP status returned by Hyundai; absent when no response was received. */
    status: Schema.optionalKey(Schema.Number),
    /** Hyundai's own error code, such as `HT_534`. */
    code: Schema.optionalKey(Schema.String),
  },
  { httpApiStatus: 502 },
) {}
