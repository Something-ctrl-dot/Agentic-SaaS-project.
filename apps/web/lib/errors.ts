export type ApiErrorCode =
  | 'VALIDATION_ERROR'
  | 'INVALID_CREDENTIALS'
  | 'USER_EXISTS'
  | 'USER_NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'CONCURRENCY_LIMITED'
  | 'INTERNAL_ERROR';

export function apiError(code: ApiErrorCode, message: string, status = 400) {
  return Response.json(
    { error: { code, message } },
    { status }
  );
}

export function mapAuthError(error: { message?: string; status?: number }): { code: ApiErrorCode; message: string; status: number } {
  const msg = error.message?.toLowerCase() || '';

  if (msg.includes('invalid login credentials') || msg.includes('invalid email or password')) {
    return { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.', status: 401 };
  }
  if (msg.includes('already registered') || msg.includes('already exists')) {
    return { code: 'USER_EXISTS', message: 'An account with this email already exists.', status: 409 };
  }
  if (msg.includes('user not found')) {
    return { code: 'USER_NOT_FOUND', message: 'No account found with this email.', status: 404 };
  }
  if (msg.includes('password')) {
    return { code: 'VALIDATION_ERROR', message: 'Password does not meet requirements.', status: 400 };
  }
  return { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred.', status: 500 };
}
