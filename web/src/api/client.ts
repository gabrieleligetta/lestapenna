/** Same-origin only (a deliberate choice): no base host, no CORS. */
const API_PREFIX = '/api/v1';

export class ApiError extends Error {
    status: number;
    /**
     * What the server called this refusal, when it named one.
     *
     * `message` is English — it is written where the failure is — so a form
     * that can say the same thing in the reader's language uses the code and
     * keeps the message as the fallback for everything it does not know.
     */
    code?: string;
    params?: Record<string, string>;

    constructor(status: number, message: string, code?: string, params?: Record<string, string>) {
        super(message);
        this.status = status;
        this.code = code;
        this.params = params;
        this.name = 'ApiError';
    }
}

export async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${API_PREFIX}${path}`, {
        ...init,
        credentials: 'include', // send the lp_session cookie
        headers: {
            Accept: 'application/json',
            // A string body is always JSON here, and `fetch` would otherwise
            // label it `text/plain`. Fastify parses that too — into a string —
            // so the handler saw an empty DTO and answered 400 about a field
            // the caller had filled in. Every caller used to repeat this header
            // and the one that forgot it (scene correction) broke silently.
            ...(typeof init?.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
            ...init?.headers,
        },
    });

    if (!response.ok) {
        let message = response.statusText;
        let code: string | undefined;
        let params: Record<string, string> | undefined;
        try {
            const body = await response.json();
            message = body.message ?? message;
            code = typeof body.code === 'string' ? body.code : undefined;
            params = body.params ?? undefined;
        } catch {
            // no JSON body, keep statusText
        }
        throw new ApiError(response.status, message, code, params);
    }

    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
}

export function loginUrl(): string {
    return `${API_PREFIX}/auth/discord`;
}

export function logout(): Promise<void> {
    return apiFetch('/auth/logout', { method: 'POST' });
}

/** What a failed request said, in the shape a form can translate. */
export interface ApiFailure {
    message: string;
    code?: string;
    params?: Record<string, string>;
}

/** The failure behind a rejection, whatever kind of thing was thrown. */
export function toFailure(reason: unknown): ApiFailure {
    if (reason instanceof ApiError) {
        return { message: reason.message, code: reason.code, params: reason.params };
    }
    return { message: reason instanceof Error ? reason.message : 'Request failed' };
}
