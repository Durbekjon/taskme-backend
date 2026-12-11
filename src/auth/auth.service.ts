import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../prisma/prisma.service';
import * as bcrypt from 'bcrypt';
import { createHash, randomInt, randomUUID } from 'crypto';
import { env } from '../config/env';
import { CreateUserDto } from '../users/dto/create-user.dto';
import { LoginDto } from './dto/login.dto';
import { OnboardingDto, OnboardingRole } from './dto/onboarding.dto';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { AuthResponse, AuthUser } from './auth.types';
import { generateWorkerPublicId, normalizeWorkerPublicId } from './creative-id';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { AppleAuthService } from './apple-auth.service';
import { AppleSignInDto } from './dto/apple-sign-in.dto';

const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
/** Minimum gap between two codes for the same user. */
const OTP_RESEND_SECONDS = 60;

/** Everything needed to build an AuthUser in one query. */
const AUTH_USER_INCLUDE = {
  userRoles: { include: { role: true } },
  workerProfile: true,
  studio: { select: { id: true, name: true, logoUrl: true } },
  // A creative can work for several studios at once, so every active
  // membership comes back, not just the first one.
  studioMembers: {
    select: { studio: { select: { id: true, name: true } }, status: true },
    orderBy: { joinedAt: 'asc' },
  },
} as const;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private whatsappService: WhatsappService,
    private appleAuth: AppleAuthService,
  ) {}

  // -------------------------------------------------------------------------
  // Shared shaping
  // -------------------------------------------------------------------------

  private toAuthUser(user: any): AuthUser {
    const firstName = user.firstName ?? '';
    const lastName = user.lastName ?? '';
    const activeStudios: { id: string; name: string }[] = (user.studioMembers ?? [])
      .filter((m: any) => m.status === 'ACTIVE' && m.studio)
      .map((m: any) => ({ id: m.studio.id, name: m.studio.name }));
    return {
      id: user.id,
      email: user.email,
      firstName: firstName || null,
      lastName: lastName || null,
      fullName: `${firstName} ${lastName}`.trim() || user.email,
      avatarUrl: user.avatarUrl ?? null,
      accountType: user.accountType ?? null,
      studioId: user.studioId ?? null,
      studio: user.studio
        ? { id: user.studio.id, name: user.studio.name, logoUrl: user.studio.logoUrl ?? null }
        : null,
      roles: user.userRoles?.map((ur: any) => ur.role.name) ?? [],
      workerProfileId: user.workerProfile?.id ?? null,
      workerPublicId: user.workerProfile?.workerPublicId ?? null,
      bio: user.workerProfile?.bio ?? null,
      primaryRole: user.workerProfile?.primaryRole ?? null,
      primaryGear: user.workerProfile?.primaryGear ?? null,
      city: user.workerProfile?.city ?? null,
      studios: activeStudios,
      // Kept for older clients that only ever showed one studio.
      memberOfStudio: activeStudios[0] ?? null,
    };
  }

  /**
   * The single place a token is minted. Every caller returns the same
   * `{ access_token, user }` envelope so no client has to guess what the
   * response contains.
   */
  buildAuthResponse(user: any): AuthResponse {
    const authUser = this.toAuthUser(user);
    const payload = {
      sub: authUser.id,
      email: authUser.email,
      roles: authUser.roles,
      studioId: authUser.studioId,
    };
    return {
      access_token: this.jwtService.sign(payload),
      user: authUser,
    };
  }

  async getAuthUser(userId: string): Promise<AuthUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: AUTH_USER_INCLUDE,
    });
    if (!user) throw new NotFoundException('User not found');
    return this.toAuthUser(user);
  }

  // -------------------------------------------------------------------------
  // Email + password
  // -------------------------------------------------------------------------

  async validateUser(email: string, pass: string) {
    const user = await this.prisma.user.findUnique({
      where: { email },
      include: AUTH_USER_INCLUDE,
    });
    // Google-only accounts have an empty password hash; bcrypt.compare would
    // reject anyway, but bail explicitly so the intent is clear.
    if (!user || !user.password) return null;
    if (!(await bcrypt.compare(pass, user.password))) return null;
    return user;
  }

  async login(loginDto: LoginDto): Promise<AuthResponse> {
    const user = await this.validateUser(loginDto.email, loginDto.password);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }
    return this.buildAuthResponse(user);
  }

  async register(createUserDto: CreateUserDto): Promise<AuthResponse> {
    const existing = await this.prisma.user.findUnique({
      where: { email: createUserDto.email },
    });
    if (existing) {
      throw new BadRequestException('An account with this email already exists');
    }

    const hashedPassword = await bcrypt.hash(createUserDto.password, 10);
    const defaultRole = await this.prisma.role.findUnique({ where: { name: 'USER' } });

    const user = await this.prisma.user.create({
      data: {
        firstName: createUserDto.firstName,
        lastName: createUserDto.lastName,
        email: createUserDto.email,
        password: hashedPassword,
        userRoles: defaultRole
          ? { create: [{ role: { connect: { id: defaultRole.id } } }] }
          : undefined,
      },
      include: AUTH_USER_INCLUDE,
    });

    // Registration logs the user straight in, same envelope as /auth/login.
    return this.buildAuthResponse(user);
  }

  // -------------------------------------------------------------------------
  // Google OAuth
  // -------------------------------------------------------------------------

  /**
   * Sign in with Apple. Matches by Apple id first, then links an existing
   * account with the same verified email, otherwise creates a new user that
   * goes through onboarding like a Google sign-up.
   */
  async signInWithApple(dto: AppleSignInDto): Promise<AuthResponse> {
    const identity = await this.appleAuth.verifyIdentityToken(dto.identityToken, dto.nonce);
    const refreshToken = dto.authorizationCode
      ? await this.appleAuth.refreshTokenFor(dto.authorizationCode)
      : null;
    const tokenUpdate = refreshToken ? { appleRefreshToken: refreshToken } : {};

    let user = await this.prisma.user.findUnique({
      where: { appleId: identity.appleId },
      include: AUTH_USER_INCLUDE,
    });

    if (!user && identity.email && identity.emailVerified) {
      const byEmail = await this.prisma.user.findUnique({ where: { email: identity.email } });
      if (byEmail && !byEmail.deletedAt) {
        user = await this.prisma.user.update({
          where: { id: byEmail.id },
          data: { appleId: identity.appleId, ...tokenUpdate },
          include: AUTH_USER_INCLUDE,
        });
      }
    }

    if (user) {
      if (user.deletedAt) throw new UnauthorizedException();
      if (refreshToken) {
        await this.prisma.user.update({ where: { id: user.id }, data: tokenUpdate });
      }
      return this.buildAuthResponse(user);
    }

    if (!identity.email) {
      // Apple omits the email after the first sign-in; without an account to
      // match there is nothing to attach it to.
      throw new BadRequestException(
        'Apple did not share an email. Remove Task.me under Settings → Apple ID → Sign in with Apple and try again.',
      );
    }

    const defaultRole = await this.prisma.role.findUnique({ where: { name: 'USER' } });
    const created = await this.prisma.user.create({
      data: {
        email: identity.email,
        appleId: identity.appleId,
        firstName: dto.firstName,
        lastName: dto.lastName,
        password: '', // Apple-only account, see validateUser()
        ...tokenUpdate,
        userRoles: defaultRole
          ? { create: [{ role: { connect: { id: defaultRole.id } } }] }
          : undefined,
      },
      include: AUTH_USER_INCLUDE,
    });
    return this.buildAuthResponse(created);
  }

  /** Exchange codes already redeemed; entries expire with the code. */
  private readonly usedExchangeCodes = new Map<string, number>();

  /**
   * Mobile Google sign-in: a 2-minute, single-use code bound to the app's
   * PKCE challenge. Only the app holding the matching verifier can redeem it.
   */
  issueMobileExchangeCode(userId: string, challenge: string): string {
    return this.jwtService.sign(
      { sub: userId, purpose: 'google-mobile', ch: challenge, jti: randomUUID() },
      { expiresIn: '2m' },
    );
  }

  async exchangeMobileCode(code: string, verifier: string): Promise<AuthResponse> {
    let payload: { sub: string; purpose?: string; ch?: string; jti?: string; exp?: number };
    try {
      payload = this.jwtService.verify(code);
    } catch {
      throw new UnauthorizedException('Sign-in link expired, please try again');
    }
    const expected = createHash('sha256').update(verifier).digest('base64url');
    if (payload.purpose !== 'google-mobile' || !payload.jti || payload.ch !== expected) {
      throw new UnauthorizedException('Invalid sign-in code');
    }

    const now = Date.now();
    for (const [jti, exp] of this.usedExchangeCodes) if (exp < now) this.usedExchangeCodes.delete(jti);
    if (this.usedExchangeCodes.has(payload.jti)) {
      throw new UnauthorizedException('Sign-in code already used');
    }
    this.usedExchangeCodes.set(payload.jti, (payload.exp ?? 0) * 1000);

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: AUTH_USER_INCLUDE,
    });
    if (!user || user.deletedAt) throw new UnauthorizedException();
    return this.buildAuthResponse(user);
  }

  async validateGoogleUser(googleUser: {
    googleId: string;
    email: string;
    firstName: string;
    lastName?: string;
    avatarUrl?: string;
    accessToken: string;
    refreshToken?: string;
  }) {
    const existing = await this.prisma.user.findUnique({
      where: { email: googleUser.email },
    });

    if (existing) {
      return this.prisma.user.update({
        where: { id: existing.id },
        data: {
          googleId: googleUser.googleId,
          googleAccessToken: googleUser.accessToken,
          // Google sends a refresh token only on first consent; a later login
          // without one must not wipe the token we already hold.
          ...(googleUser.refreshToken ? { googleRefreshToken: googleUser.refreshToken } : {}),
          avatarUrl: googleUser.avatarUrl,
        },
        include: AUTH_USER_INCLUDE,
      });
    }

    const defaultRole = await this.prisma.role.findUnique({ where: { name: 'USER' } });
    return this.prisma.user.create({
      data: {
        email: googleUser.email,
        firstName: googleUser.firstName,
        lastName: googleUser.lastName,
        googleId: googleUser.googleId,
        googleAccessToken: googleUser.accessToken,
        googleRefreshToken: googleUser.refreshToken ?? null,
        avatarUrl: googleUser.avatarUrl,
        password: '', // Google-only account, see validateUser()
        userRoles: defaultRole
          ? { create: [{ role: { connect: { id: defaultRole.id } } }] }
          : undefined,
      },
      include: AUTH_USER_INCLUDE,
    });
  }

  // -------------------------------------------------------------------------
  // Onboarding
  // -------------------------------------------------------------------------

  async onboarding(userId: string, dto: OnboardingDto): Promise<AuthResponse> {
    const existingUser = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { userRoles: true, workerProfile: true },
    });
    if (!existingUser) throw new NotFoundException('User not found');

    // When verification is on, the number on the account is the one that was
    // proven over WhatsApp - never a fresh value from the request body.
    let whatsapp = dto.whatsapp;
    if (env.whatsappOtpRequired) {
      if (!existingUser.whatsappVerified || !existingUser.whatsapp) {
        throw new ForbiddenException('Verify your WhatsApp number before continuing.');
      }
      whatsapp = existingUser.whatsapp;
    }

    const roleName = dto.role === OnboardingRole.STUDIO ? 'ADMIN' : 'CREATIVE';
    const role = await this.prisma.role.upsert({
      where: { name: roleName },
      update: {},
      create: { name: roleName },
    });

    const hasRole = existingUser.userRoles.some((ur) => ur.roleId === role.id);
    const userRolesUpdate = hasRole ? undefined : { create: { roleId: role.id } };

    if (dto.role === OnboardingRole.STUDIO) {
      const user = await this.prisma.$transaction(async (tx) => {
        const studio = await tx.studio.create({
          data: {
            name: dto.studioName || 'My Studio',
            address: dto.studioLocation || '',
            createdById: userId,
          },
        });
        return tx.user.update({
          where: { id: userId },
          data: {
            firstName: dto.firstName,
            lastName: dto.lastName,
            whatsapp,
            accountType: 'studio',
            studioId: studio.id,
            userRoles: userRolesUpdate,
            // The studio owner is also a team member, otherwise they do not
            // appear in their own crew list.
            studioMembers: {
              create: { studioId: studio.id, role: 'OWNER', status: 'ACTIVE' },
            },
          },
          include: AUTH_USER_INCLUDE,
        });
      });
      return this.buildAuthResponse(user);
    }

    const workerPublicId =
      (dto.creativeId && normalizeWorkerPublicId(dto.creativeId)) ||
      (await this.generateUniqueWorkerPublicId());

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        firstName: dto.firstName,
        lastName: dto.lastName,
        whatsapp,
        accountType: 'worker',
        userRoles: userRolesUpdate,
        workerProfile: existingUser.workerProfile
          ? {
              update: {
                primaryRole: dto.specialization,
                primaryGear: dto.primaryGear,
              },
            }
          : {
              create: {
                workerPublicId,
                primaryRole: dto.specialization,
                primaryGear: dto.primaryGear,
              },
            },
      },
      include: AUTH_USER_INCLUDE,
    });
    return this.buildAuthResponse(user);
  }

  private async generateUniqueWorkerPublicId(): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = generateWorkerPublicId();
      const clash = await this.prisma.workerProfile.findUnique({
        where: { workerPublicId: candidate },
        select: { id: true },
      });
      if (!clash) return candidate;
    }
    throw new BadRequestException('Could not allocate a creative ID, please retry');
  }

  // -------------------------------------------------------------------------
  // WhatsApp OTP
  // -------------------------------------------------------------------------

  async sendWhatsappOtp(userId: string, dto: SendOtpDto) {
    const current = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { whatsappOtpExpiry: true },
    });
    if (current?.whatsappOtpExpiry) {
      const sentAt = current.whatsappOtpExpiry.getTime() - OTP_TTL_MINUTES * 60_000;
      const wait = Math.ceil((sentAt + OTP_RESEND_SECONDS * 1000 - Date.now()) / 1000);
      if (wait > 0) {
        throw new HttpException(
          `Please wait ${wait}s before requesting a new code.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const otp = String(randomInt(100000, 1000000));
    const expiry = new Date(Date.now() + OTP_TTL_MINUTES * 60_000);

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        whatsapp: dto.phoneNumber,
        // Stored hashed: a database leak should not hand over live OTPs.
        whatsappOtp: await bcrypt.hash(otp, 10),
        whatsappOtpExpiry: expiry,
        whatsappOtpAttempts: 0,
        whatsappVerified: false,
      },
    });

    await this.whatsappService.sendOtp(dto.phoneNumber, otp);
    return { message: 'OTP sent successfully', resendAfterSeconds: OTP_RESEND_SECONDS };
  }

  async verifyWhatsappOtp(userId: string, dto: VerifyOtpDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    if (!user.whatsappOtp || !user.whatsappOtpExpiry) {
      throw new BadRequestException('No OTP was requested');
    }
    if (new Date() > user.whatsappOtpExpiry) {
      throw new BadRequestException('OTP expired, please request a new one');
    }
    if (user.whatsappOtpAttempts >= OTP_MAX_ATTEMPTS) {
      throw new BadRequestException('Too many attempts, please request a new OTP');
    }

    if (!(await bcrypt.compare(dto.otp, user.whatsappOtp))) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { whatsappOtpAttempts: { increment: 1 } },
      });
      throw new BadRequestException('Invalid OTP');
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        whatsappVerified: true,
        whatsappOtp: null,
        whatsappOtpExpiry: null,
        whatsappOtpAttempts: 0,
      },
    });

    return { message: 'WhatsApp verified successfully', verified: true };
  }
}
