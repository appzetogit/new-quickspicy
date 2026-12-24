import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { MAX_UPLOAD_MB } from './upload.js';
import { toPublicError } from '../utils/publicError.js';

const errorHandler = (err, req, res, next) => {
    let statusCode = err.statusCode || 500;
    let message = err.message || 'Server Error';

    if (err.name === 'MulterError') {
        statusCode = 400;
        if (err.code === 'LIMIT_FILE_SIZE') {
            // Names the actual limit. "Image is too large" left an admin with a
            // 30MB GIF no way to know whether to shrink it a little or a lot.
            statusCode = 413;
            message = `File is too large. Maximum size is ${MAX_UPLOAD_MB}MB.`;
        } else if (err.code === 'LIMIT_FILE_COUNT') {
            message = 'Only one file can be uploaded at a time';
        } else {
            message = err.message || 'Invalid upload';
        }
    }

    // Business-layer rate limits (RateLimitError) must advertise when to retry,
    // the same way the HTTP limiter's handler does. Without this a 429 from the
    // per-phone OTP quota is indistinguishable from a permanent failure.
    if (err.retryAfterSeconds) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
    }

    const requestId = req.requestId || '-';

    // Upload errors above are already worded for people. Anything else passes
    // through toPublicError: errors raised on purpose keep their message, and
    // unexpected ones -- a failed query, a crash -- are withheld from the
    // response and logged in full here instead.
    let internal = false;
    if (err.name !== 'MulterError') {
        const pub = toPublicError(err);
        internal = pub.internal;
        logger.error(
            `[${requestId}] ${req.method} ${req.originalUrl} ${pub.statusCode} - ${err.name || 'Error'} - ${message}`
        );
        statusCode = pub.statusCode;
        message = pub.message;
    } else {
        logger.error(`[${requestId}] ${req.method} ${req.originalUrl} ${statusCode} - ${err.name} - ${message}`);
    }
    // A withheld error is only useful to whoever fixes it if its stack is kept.
    if ((internal || config.nodeEnv === 'development') && err.stack) {
        logger.error(`[${requestId}] ${err.stack}`);
    }

    res.status(statusCode).json({
        success: false,
        // `message` matches sendError() and every success response, so clients reading
        // data.message see thrown-error text (ValidationError, NotFoundError, ...) too.
        message,
        error: message, // retained for clients already reading this key
        // A reference the person can quote, which finds the full error in the log.
        ...(internal ? { requestId } : {}),
        // What the app should do about it, e.g. RIDER_PHOTO_REQUIRED opens the camera.
        ...(err.name === 'ValidationError' && err.code ? { code: err.code } : {}),
        ...(err.retryAfterSeconds ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
        // A blocked customer: the app shows message, and may show banReason.
        ...(err.isBlocked ? { isBlocked: true, banReason: err.banReason ?? null } : {})
    });
};

export default errorHandler;
