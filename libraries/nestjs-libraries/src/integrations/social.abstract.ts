import { validateUrlForSSRF } from "@postpilot/helpers/utils/ssrf-validator";
import { timer } from "@postpilot/helpers/utils/timer";
import type { Integration } from "@prisma/client";
import { ApplicationFailure } from "@temporalio/activity";
import {
	parseRetryAfterMs,
	socialRateLimitService,
} from "./social-rate-limit.service";

export class RefreshToken extends ApplicationFailure {
	constructor(identifier: string, json: string, body: BodyInit, message = "") {
		super(message, "refresh_token", true, [
			{
				identifier,
				json,
				body,
			},
		]);
	}
}

export class BadBody extends ApplicationFailure {
	constructor(identifier: string, json: string, body: BodyInit, message = "") {
		super(message, "bad_body", true, [
			{
				identifier,
				json,
				body,
			},
		]);
	}
}

export class RateLimitExceeded extends ApplicationFailure {
	constructor(
		public readonly retryAfterMs: number,
		message = "Rate limit exceeded",
		details: unknown[] = [],
	) {
		super(message, "rate_limit", true, [{ retryAfterMs }, ...details]);
	}
}

export class NotEnoughScopes {
	constructor(
		public message = "Not enough scopes, when choosing a provider, please add all the scopes",
	) {}
}

function safeStringify(obj: any) {
	const seen = new WeakSet();

	return JSON.stringify(obj, (key, value) => {
		if (typeof value === "object" && value !== null) {
			if (seen.has(value)) {
				return "[Circular]";
			}
			seen.add(value);
		}
		return value;
	});
}

export abstract class SocialAbstract {
	abstract identifier: string;
	maxConcurrentJob = 1;
	private _activeJobs = 0;
	private _jobQueue: Array<() => void> = [];

	private async acquireConcurrencySlot(): Promise<void> {
		const limit = Math.max(1, this.maxConcurrentJob || 1);
		if (this._activeJobs < limit) {
			this._activeJobs += 1;
			return;
		}
		await new Promise<void>((resolve) => {
			this._jobQueue.push(() => {
				this._activeJobs += 1;
				resolve();
			});
		});
	}

	private releaseConcurrencySlot(): void {
		this._activeJobs = Math.max(0, this._activeJobs - 1);
		const next = this._jobQueue.shift();
		if (next) {
			next();
		}
	}

	public handleErrors(
		body: string,
	):
		| { type: "refresh-token" | "bad-body" | "retry"; value: string }
		| undefined {
		return undefined;
	}

	public async mention(
		token: string,
		d: { query: string },
		id: string,
		integration: Integration,
	): Promise<
		| { id: string; label: string; image: string; doNotCache?: boolean }[]
		| { none: true }
	> {
		return { none: true };
	}

	async runInConcurrent<T>(
		func: (...args: any[]) => Promise<T>,
		ignoreConcurrency?: boolean,
	) {
		if (!ignoreConcurrency) {
			await this.acquireConcurrencySlot();
		}
		let value: any;
		try {
			value = await func();
		} catch (err) {
			const handle = this.handleErrors(safeStringify(err));
			value = { err: true, value: "Unknown Error", ...(handle || {}) };
		} finally {
			if (!ignoreConcurrency) {
				this.releaseConcurrencySlot();
			}
		}

		if (value && value?.err && value?.value) {
			if (value.type === "refresh-token") {
				throw new RefreshToken(
					"",
					safeStringify({}),
					{} as any,
					value.value || "",
				);
			}
			throw new BadBody("", safeStringify({}), {} as any, value.value || "");
		}

		return value;
	}

	async fetch(
		url: string,
		options: RequestInit = {},
		identifier = "",
		totalRetries = 0,
		ignoreConcurrency = false,
	): Promise<Response> {
		try {
			await validateUrlForSSRF(url);
		} catch (e) {
			throw new Error("Invalid URL provided");
		}
		const request = await fetch(url, options);
		const activeContext = socialRateLimitService.getActiveContext();
		if (activeContext && request?.headers) {
			await socialRateLimitService.recordResponseHeaders(
				activeContext.integrationId,
				request.headers,
			);
		}

		if (request.status >= 200 && request.status < 300) {
			return request;
		}

		let json = "{}";
		try {
			json = await request.text();
		} catch (err) {
			json = "{}";
		}

		const handleError = this.handleErrors(json || "{}");

		const isRateLimit =
			request.status === 429 ||
			json.includes("rate_limit_exceeded") ||
			json.includes("Rate limit");

		if (isRateLimit) {
			const parsedRetryAfterMs = parseRetryAfterMs(request?.headers);
			const retryAfterMs =
				parsedRetryAfterMs !== undefined && parsedRetryAfterMs > 0
					? parsedRetryAfterMs
					: undefined;
			const hit = activeContext
				? await socialRateLimitService.recordRateLimitHit(
						activeContext.integrationId,
						retryAfterMs,
					)
				: undefined;
			const effectiveRetryAfterMs = Math.max(
				retryAfterMs ?? 0,
				hit?.waitMs ?? 0,
				5000,
			);

			if (
				(retryAfterMs !== undefined && retryAfterMs > 30000) ||
				totalRetries >= 2
			) {
				throw new RateLimitExceeded(
					effectiveRetryAfterMs,
					`Rate limit exceeded${identifier ? ` (${identifier})` : ""}`,
					[
						{
							identifier,
							status: request.status,
							retryAfterMs: effectiveRetryAfterMs,
						},
					],
				);
			}

			await timer(Math.max(5000, retryAfterMs ?? 5000));
			return this.fetch(
				url,
				options,
				identifier,
				totalRetries + 1,
				ignoreConcurrency,
			);
		}

		if (totalRetries > 2) {
			throw new BadBody(identifier, "{}", options.body || "{}");
		}

		if (request.status === 500 && !handleError) {
			await timer(5000);
			return this.fetch(
				url,
				options,
				identifier,
				totalRetries + 1,
				ignoreConcurrency,
			);
		}

		if (handleError?.type === "retry") {
			await timer(5000);
			return this.fetch(
				url,
				options,
				identifier,
				totalRetries + 1,
				ignoreConcurrency,
			);
		}

		if (
			(request.status === 401 &&
				(handleError?.type === "refresh-token" || !handleError)) ||
			handleError?.type === "refresh-token"
		) {
			throw new RefreshToken(
				identifier,
				json,
				options.body!,
				handleError?.value,
			);
		}

		throw new BadBody(
			identifier,
			json,
			options.body!,
			handleError?.value || "",
		);
	}

	checkScopes(required: string[], got: string | string[]) {
		if (Array.isArray(got)) {
			if (!required.every((scope) => got.includes(scope))) {
				throw new NotEnoughScopes();
			}

			return true;
		}

		const newGot = decodeURIComponent(got);

		const splitType = newGot.indexOf(",") > -1 ? "," : " ";
		const gotArray = newGot.split(splitType);
		if (!required.every((scope) => gotArray.includes(scope))) {
			throw new NotEnoughScopes();
		}

		return true;
	}
}
