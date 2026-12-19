import { z } from '../../utils/zod.js';
import { ValidationError } from '../../core/auth/errors.js';
import { normalizePlatform } from '../../utils/platform.js';

const schema = z.object({
    // Apps send null when the session is already gone. Sign-out must still go
    // through, to stop notifications on that phone.
    refreshToken: z.string().nullish(),
    fcmToken: z.string().nullish(),
    platform: z.preprocess(
        (value) => normalizePlatform(value, { allowUndefined: true }),
        z.enum(['web', 'mobile']).optional()
    )
});

export const validateLogoutDto = (body) => {
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0].message);
    }
    return result.data;
};
