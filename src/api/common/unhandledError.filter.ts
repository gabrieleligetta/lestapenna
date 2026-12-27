import {
    ArgumentsHost,
    Catch,
    ExceptionFilter,
    HttpException,
    HttpStatus,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { logger } from '../../utils/logger';
import { ResourceAdmissionBlockedError } from '../../services/resourceProtection';

const log = logger('API');

/**
 * The last thing that sees an error before the client does.
 *
 * Nest's own logger is switched off in `main.ts` in favour of this project's,
 * and nothing was catching what a handler throws: an unexpected error reached
 * the browser as a bare 500 and was written down **nowhere**. A 500 nobody can
 * explain is worse than the bug that caused it — it is a bug that cannot be
 * looked into, only guessed at.
 *
 * So: the response is unchanged (a 500 still says nothing to the client, which
 * is right — an internal message may name a table, a path or a key), and the
 * stack goes to the log with the method, the route and the campaign it happened
 * on. Anything a handler threw deliberately keeps its own status and body.
 */
@Catch()
export class UnhandledErrorFilter implements ExceptionFilter {
    catch(exception: unknown, host: ArgumentsHost): void {
        const http = host.switchToHttp();
        const request = http.getRequest<FastifyRequest & { campaignId?: number }>();
        const reply = http.getResponse<FastifyReply>();
        const where = `${request?.method ?? '?'} ${request?.url ?? '?'}`
            + (request?.campaignId ? ` (campaign ${request.campaignId})` : '');

        if (exception instanceof ResourceAdmissionBlockedError) {
            void reply.status(HttpStatus.SERVICE_UNAVAILABLE).send({
                code: exception.code, message: exception.message, resource: exception.resource,
                repair_url: `/guilds/${exception.guildId}/ai`,
            });
            return;
        }

        if (exception instanceof HttpException) {
            const status = exception.getStatus();
            // A 5xx thrown on purpose is still ours to explain; a 4xx is the
            // request being wrong, and saying so twice helps nobody.
            if (status >= 500) log.error(`${where} → ${status}: ${exception.message}`);
            void reply.status(status).send(exception.getResponse());
            return;
        }

        const error = exception as Error;
        log.error(`${where} failed: ${error?.stack ?? String(exception)}`);
        void reply.status(HttpStatus.INTERNAL_SERVER_ERROR).send({
            statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
            message: 'Internal server error',
        });
    }
}
