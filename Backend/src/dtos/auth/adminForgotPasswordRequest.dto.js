import { z } from '../../utils/zod.js';
import { ValidationError } from '../../core/auth/errors.js';

const schema = z.object({
    email: z.string().email('Invalid email').transform((v) => v.trim().toLowerCase())
});

export const validateAdminForgotPasswordRequestDto = (body) => {
    const result = schema.safeParse(body);
    if (!result.success) {
        throw new ValidationError(result.error.issues[0]?.message || 'Invalid email');
    }
    return result.data;
};
