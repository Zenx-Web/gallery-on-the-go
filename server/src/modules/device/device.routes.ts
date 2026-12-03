/**
 * Device Routes
 *
 * GET    /api/devices          — List all devices (admin)
 * POST   /api/devices/register — Register a new device (Android app)
 * GET    /api/devices/:id      — Get device details (admin)
 * DELETE /api/devices/:id      — Remove a device (admin)
 * PUT    /api/devices/:id/fcm-token — Update FCM token (Android app)
 */

import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { authenticate, AuthenticatedRequest } from '../../middleware/auth.middleware.js';
import {
  registerDevice,
  listDevices,
  getDeviceById,
  deleteDevice,
  updateFcmToken,
  validateDeviceToken,
  getDeviceSocketId,
  clearFcmToken,
} from './device.service.js';
import { wakeDevice } from '../relay/fcm.service.js';
import { wakeDeviceSocket } from '../relay/relay.gateway.js';

const router = Router();

/** Device registration validation */
const registerSchema = z.object({
  deviceName: z.string().min(1).max(100),
  deviceModel: z.string().max(100).nullable().optional(),
  androidVersion: z.string().max(20).nullable().optional(),
});

/** FCM token update validation */
const fcmTokenSchema = z.object({
  fcmToken: z.string().min(1),
});

/**
 * GET /api/devices
 * List all registered devices with their real-time status.
 * Requires admin authentication.
 */
router.get('/', authenticate, async (_req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const devices = await listDevices();

    res.json({
      success: true,
      data: devices,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: (err as Error).message,
    });
  }
});

/**
 * POST /api/devices/register
 * Register a new Android device.
 * Called by the Android app on first connection.
 */
router.post('/register', async (req: Request, res: Response): Promise<void> => {
  const validation = registerSchema.safeParse(req.body);

  if (!validation.success) {
    res.status(400).json({
      success: false,
      error: 'Validation failed',
      details: validation.error.flatten().fieldErrors,
    });
    return;
  }

  try {
    const { deviceName, deviceModel, androidVersion } = validation.data;
    const result = await registerDevice(
      deviceName,
      deviceModel ?? null,
      androidVersion ?? null
    );
    console.log(`  📝 Device registered: ${result.device.deviceName} (${result.device.id}, isNew=${result.isNew})`);

    res.status(result.isNew ? 201 : 200).json({
      success: true,
      data: {
        device: {
          id: result.device.id,
          deviceName: result.device.deviceName,
          deviceModel: result.device.deviceModel,
        },
        token: result.token,
        isNew: result.isNew,
      },
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: (err as Error).message,
    });
  }
});

/**
 * GET /api/devices/:id
 * Get details for a specific device.
 * Requires admin authentication.
 */
router.get('/:id', authenticate, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const device = await getDeviceById(String(req.params.id));

    if (!device) {
      res.status(404).json({
        success: false,
        error: 'Device not found',
      });
      return;
    }

    res.json({
      success: true,
      data: device,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: (err as Error).message,
    });
  }
});

/**
 * DELETE /api/devices/:id
 * Remove a registered device.
 * Requires admin authentication.
 */
router.delete('/:id', authenticate, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    await deleteDevice(String(req.params.id));

    res.json({
      success: true,
      message: 'Device removed successfully',
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: (err as Error).message,
    });
  }
});

/**
 * PUT /api/devices/:id/fcm-token
 * Update the FCM token for a device.
 * Called by the Android app when FCM token refreshes.
 */
router.put('/:id/fcm-token', async (req: Request, res: Response): Promise<void> => {
  // Validate device token
  const deviceToken = req.headers['x-device-token'];

  if (!deviceToken || Array.isArray(deviceToken)) {
    res.status(401).json({
      success: false,
      error: 'Missing device token',
    });
    return;
  }

  const device = await validateDeviceToken(deviceToken);

  if (!device || device.id !== String(req.params.id)) {
    res.status(403).json({
      success: false,
      error: 'Invalid device token',
    });
    return;
  }

  const validation = fcmTokenSchema.safeParse(req.body);

  if (!validation.success) {
    res.status(400).json({
      success: false,
      error: 'Validation failed',
    });
    return;
  }

  try {
    await updateFcmToken(String(req.params.id), validation.data.fcmToken);

    res.json({
      success: true,
      message: 'FCM token updated',
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: (err as Error).message,
    });
  }
});

/**
 * POST /api/devices/:id/wake
 * Send a wake-up / ping signal to a device (via socket liveness probe and/or FCM).
 * The device receives it and reconnects/wakes automatically.
 * Requires admin authentication.
 *
 * Wake delivery strategy:
 *
 * 1. **Socket liveness probe** — if the device has an active socket entry,
 *    send an Engine.IO ping and wait briefly for a pong. A responsive socket
 *    is confirmed online (`already_online`); an unresponsive zombie socket is
 *    disconnected immediately so it cannot collide with the woken reconnect.
 *
 * 2. **FCM high-priority data push** — when no live, responsive socket is
 *    available, send a `gallery_wake` data message via FCM V1 so the Android
 *    app's FCM handler (`fcm_handler.dart`) restarts/reconnects the socket.
 */
router.post('/:id/wake', authenticate, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const deviceId = String(req.params.id);

    const device = await getDeviceById(deviceId);
    if (!device) {
      res.status(404).json({ success: false, error: 'Device not found' });
      return;
    }

    // ── Step 1: Verify live socket via Engine.IO ping/pong ──
    // If unresponsive, wakeDeviceSocket disconnects the zombie socket and
    // returns false so we fall through cleanly to FCM wake.
    const socketId = getDeviceSocketId(deviceId);
    const socketAlive = socketId ? await wakeDeviceSocket(deviceId) : false;

    if (socketAlive) {
      res.json({
        success: true,
        data: { status: 'already_online', socketAlive: true },
      });
      return;
    }

    // ── Step 2: FCM push to wake offline / zombie device ──
    if (device.fcmToken) {
      const result = await wakeDevice(device.fcmToken, deviceId);

      if (result.unregistered) {
        // Token is permanently dead — app was uninstalled or token rotated.
        // Clear it so we stop trying and the dashboard can show an honest status.
        await clearFcmToken(deviceId);
        res.json({
          success: false,
          data: { status: 'fcm_unregistered', socketAlive: false },
          error: 'The FCM token is no longer valid — the app may have been uninstalled or reinstalled. Open it on the device to re-register.',
        });
        return;
      }

      if (result.ok) {
        res.json({
          success: true,
          data: { status: 'wake_sent', socketAlive: false },
        });
        return;
      }

      // FCM send failed (transient or unconfigured) — report honestly
      res.json({
        success: false,
        data: { status: 'fcm_failed', socketAlive: false },
        error: 'FCM delivery failed after retries. The device may come online when it next has connectivity.',
      });
      return;
    }

    res.status(422).json({
      success: false,
      error: 'Device has no FCM token and is not reachable via socket. Open the app on the device first.',
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

export const deviceRoutes = router;
