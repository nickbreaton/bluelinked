import { it, expect } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { BlueLinkyService, SeatTemperature } from "./BlueLinkyService";
import { beforeEach, vi } from "vitest";
import { BlueLinky } from "bluelinky";

const mocks = vi.hoisted(() => {
  const vehicle = {
    vin: vi.fn().mockReturnValue("VIN"),
    location: vi.fn().mockResolvedValue({}),
    _request: vi.fn().mockResolvedValue({ statusCode: 200 }),
    getDefaultHeaders: vi.fn(() => ({ "X-Bluelink-Header": "1" })),
    userConfig: {
      username: "test-user",
    },
    vehicleConfig: {
      vin: "VIN",
    },
  };
  return {
    login: vi.fn().mockResolvedValue("login good"),
    getVehicles: vi.fn(async () => [vehicle]),
    vehicle,
    request: vi.fn(
      (
        req: HttpClientRequest.HttpClientRequest,
      ): Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError> =>
        Effect.succeed(HttpClientResponse.fromWeb(req, new Response("asd"))),
    ),
  };
});

vi.mock("bluelinky", () => {
  return {
    BlueLinky: vi.fn(function () {
      return { login: mocks.login, getVehicles: mocks.getVehicles };
    }),
  };
});

beforeEach(() => vi.clearAllMocks());

const mockLayer = BlueLinkyService.layer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        BLUELINKY_USERNAME: "test-user",
        BLUELINKY_PASSWORD: "test-password",
        BLUELINKY_BRAND: "hyundai",
        BLUELINKY_REGION: "US",
        BLUELINKY_PIN: "0000",
      }),
    ),
  ),
  Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(mocks.request))),
);

it.effect("lazy initializes and logs in", () =>
  Effect.gen(function* () {
    const { fetchLocation } = yield* BlueLinkyService;

    expect(BlueLinky).not.toHaveBeenCalled();
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.vehicle.location).not.toHaveBeenCalled();

    yield* fetchLocation;

    expect(BlueLinky).toHaveBeenCalledWith({
      brand: "hyundai",
      region: "US",
      username: "test-user",
      password: "test-password",
      pin: "0000",
      autoLogin: false,
    });
    expect(mocks.login).toHaveBeenCalled();
    expect(mocks.vehicle.location).toHaveBeenCalled();

    yield* fetchLocation;

    expect(BlueLinky).toHaveBeenCalledOnce();
    expect(mocks.login).toHaveBeenCalledOnce();
    expect(mocks.getVehicles).toHaveBeenCalledOnce();
    expect(mocks.vehicle.location).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("can remote start", () =>
  Effect.gen(function* () {
    const { start } = yield* BlueLinkyService;

    yield* start({
      airTemperature: 69,
      defrost: true,
      driverSeatHeater: SeatTemperature.High,
      passengerSeatHeater: SeatTemperature.Low,
    });

    const request = mocks.request.mock.lastCall![0];

    expect(request.url).toEqual("https://api.telematics.hyundaiusa.com/ac/v2/rcs/rsc/start");
    expect(request.headers).toEqual(
      expect.objectContaining({ "x-bluelink-header": "1", "content-type": "application/json" }),
    );
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("can lock the vehicle", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;

    yield* lock();

    expect(mocks.vehicle._request).toHaveBeenCalledWith("/ac/v2/rcs/rdo/off", {
      method: "POST",
      headers: { "X-Bluelink-Header": "1" },
      body: "userName=test-user&vin=VIN",
    });
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("flashes lights using the lights-only endpoint", () =>
  Effect.gen(function* () {
    const { lights } = yield* BlueLinkyService;

    yield* lights();

    const request = mocks.request.mock.lastCall![0];
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://api.telematics.hyundaiusa.com/ac/v2/rcs/rhl/light");
    expect(request.headers).toEqual(
      expect.objectContaining({ "x-bluelink-header": "1", "content-type": "application/json" }),
    );
    expect(request.body._tag).toBe("Uint8Array");
    if (request.body._tag === "Uint8Array") {
      expect(JSON.parse(new TextDecoder().decode(request.body.body))).toEqual({
        userName: "test-user",
        vin: "VIN",
      });
    }
  }).pipe(Effect.provide(mockLayer)),
);

const rejection = JSON.stringify({
  errorCode: 502,
  errorSubCode: "HT_534",
  errorMessage: "Please try again later.",
});
const hyundaiError = { _tag: "VehicleError", message: "Please try again later.", code: "HT_534" };

const respond = (status: number, body: string) => (req: HttpClientRequest.HttpClientRequest) =>
  Effect.succeed(HttpClientResponse.fromWeb(req, new Response(body, { status })));

/** Runs an effect to its error (or undefined), skipping past the pause before a retry. */
const outcome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.match(effect, { onFailure: (e) => e, onSuccess: () => undefined }));
    yield* TestClock.adjust("1 second");
    return yield* Fiber.join(fiber);
  });

it.effect("retries a failed lock once", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;
    mocks.vehicle._request.mockResolvedValueOnce({ statusCode: 503, body: rejection });

    expect(yield* outcome(lock())).toBeUndefined();
    expect(mocks.vehicle._request).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("reports a lock that fails twice", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;
    mocks.vehicle._request
      .mockResolvedValueOnce({ statusCode: 503, body: rejection })
      .mockResolvedValueOnce({ statusCode: 503, body: rejection });

    expect(yield* outcome(lock())).toMatchObject({ ...hyundaiError, status: 503 });
    expect(mocks.vehicle._request).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("returns Hyundai's lock rejection without retrying a 400", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;
    mocks.vehicle._request.mockResolvedValueOnce({ statusCode: 400, body: rejection });

    expect(yield* outcome(lock())).toMatchObject({ ...hyundaiError, status: 400 });
    expect(mocks.vehicle._request).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("reports a rejected command without retrying", () =>
  Effect.gen(function* () {
    const { lights } = yield* BlueLinkyService;
    mocks.request.mockImplementationOnce(respond(400, rejection));

    expect(yield* outcome(lights())).toMatchObject({ ...hyundaiError, status: 400 });
    expect(mocks.request).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("gives up after one retry", () =>
  Effect.gen(function* () {
    const { lights } = yield* BlueLinkyService;
    mocks.request.mockImplementationOnce(respond(503, "")).mockImplementationOnce(respond(502, rejection));

    expect(yield* outcome(lights())).toMatchObject({ ...hyundaiError, status: 502 });
    expect(mocks.request).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("retries when Hyundai cannot be reached", () =>
  Effect.gen(function* () {
    const { lights } = yield* BlueLinkyService;
    mocks.request.mockImplementationOnce((request) =>
      Effect.fail(new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request }) })),
    );

    expect(yield* outcome(lights())).toBeUndefined();
    expect(mocks.request).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("reports a login failure without retrying", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;
    // the shape bluelinky throws: a wrapper whose `source` is the HTTP error
    mocks.login.mockRejectedValueOnce(
      Object.assign(new Error("wrapped"), { source: { statusCode: 401, body: JSON.parse(rejection) } }),
    );

    expect(yield* outcome(lock())).toMatchObject({ ...hyundaiError, status: 401 });
    expect(mocks.login).toHaveBeenCalledOnce();
    expect(mocks.vehicle._request).not.toHaveBeenCalled();
  }).pipe(Effect.provide(mockLayer)),
);

it.effect("retries an unsuccessful login once", () =>
  Effect.gen(function* () {
    const { lock } = yield* BlueLinkyService;
    mocks.login.mockResolvedValueOnce("login bad").mockResolvedValueOnce("login bad");

    expect(yield* outcome(lock())).toMatchObject({ _tag: "VehicleError", message: "BlueLink login failed" });
    expect(mocks.login).toHaveBeenCalledTimes(2);
    expect(mocks.vehicle._request).not.toHaveBeenCalled();
  }).pipe(Effect.provide(mockLayer)),
);
