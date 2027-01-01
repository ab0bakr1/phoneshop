import { ArgumentsHost, Catch, ExceptionFilter, HttpException } from '@nestjs/common';
import { MessageCode, resolveLocale, translate } from '@phoneshop/shared';

export class DomainError extends HttpException {
  constructor(readonly code: MessageCode, status: number, readonly details?: object) { super(code, status); }
}

@Catch(DomainError)
export class DomainErrorFilter implements ExceptionFilter {
  catch(error: DomainError, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const locale = resolveLocale(http.getRequest().headers['accept-language']);
    http.getResponse().status(error.getStatus()).json({ code: error.code, message: translate(error.code, locale), details: error.details });
  }
}
