import { type NextFunction, type Request, type Response } from 'express';
import { type DecodedIdToken } from 'firebase-admin/auth';
import { getOrCreateUser } from '../db/users.ts';
import { adminAuth } from '../lib/firebase-admin.ts';

export interface AuthRequest extends Request {
  user?: DecodedIdToken;
}

export async function verifyBearerToken(token: string): Promise<DecodedIdToken> {
  const decodedToken = await adminAuth.verifyIdToken(token);
  await getOrCreateUser(decodedToken.uid, decodedToken.email || '');
  return decodedToken;
}

export const requireAuth = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Vui lòng đăng nhập để tiếp tục.' });
    return;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Thiếu mã xác thực phiên đăng nhập.' });
    return;
  }

  try {
    req.user = await verifyBearerToken(token);
    next();
  } catch (error) {
    console.error('Error verifying Firebase ID token:', error);
    res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.' });
  }
};
