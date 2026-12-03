import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter_background_service/flutter_background_service.dart';
import 'package:http/http.dart' as http;

import '../core/constants.dart';

StreamSubscription<String>? _tokenRefreshSub;
StreamSubscription<RemoteMessage>? _onMessageSub;
StreamSubscription<RemoteMessage>? _onMessageOpenedSub;

/// Registers with FCM, uploads our token to the server, and wires up
/// the message listener that sends a 'reconnect' IPC event to the
/// background service isolate when a gallery_wake push arrives.
///
/// Must be called from within the background isolate ([onStart]).
Future<void> initFcmHandler({
  required ServiceInstance service,
  required String deviceId,
  required String deviceToken,
  required String serverUrl,
  void Function()? onReconnect,
}) async {
  try {
    // Firebase must be initialised in every isolate that uses it.
    if (Firebase.apps.isEmpty) {
      await Firebase.initializeApp();
    }

    final messaging = FirebaseMessaging.instance;

    // On Android, notification permission (POST_NOTIFICATIONS, Android 13+)
    // is already requested from the UI isolate in status_screen.dart, where
    // an Activity is actually attached. Calling requestPermission() here
    // throws "Unable to detect current Android Activity" every time, since
    // this runs in the headless background-service isolate — and, left
    // unguarded, that exception used to abort this entire function before
    // getToken()/token registration ever ran. Only call it on iOS, where
    // it's the real permission-request path, and isolate it so a failure
    // there can never block FCM token registration below.
    if (!Platform.isAndroid) {
      try {
        await messaging.requestPermission(alert: false, badge: false, sound: false);
      } catch (e) {
        print('[FCM] requestPermission failed (non-fatal): $e');
      }
    }

    // Upload current token — retried with backoff since this runs once per
    // service start and a transient failure here (cold Play Services, flaky
    // network right after boot) would otherwise leave the device silently
    // unreachable via FCM until the next service restart.
    String? token;
    for (var attempt = 1; attempt <= 3; attempt++) {
      try {
        token = await messaging.getToken();
        if (token != null) break;
      } catch (e) {
        print('[FCM] getToken attempt $attempt failed: $e');
      }
      if (attempt < 3) await Future.delayed(Duration(seconds: attempt * 3));
    }

    if (token != null) {
      var registered = await _registerFcmToken(
        serverUrl: serverUrl,
        deviceId: deviceId,
        deviceToken: deviceToken,
        fcmToken: token,
      );
      for (var attempt = 1; attempt < 3 && !registered; attempt++) {
        await Future.delayed(Duration(seconds: attempt * 3));
        registered = await _registerFcmToken(
          serverUrl: serverUrl,
          deviceId: deviceId,
          deviceToken: deviceToken,
          fcmToken: token,
        );
      }
    } else {
      print('[FCM] Could not obtain an FCM token after retries');
    }

    // Keep token fresh — FCM rotates it occasionally.
    await _tokenRefreshSub?.cancel();
    _tokenRefreshSub = messaging.onTokenRefresh.listen((newToken) {
      _registerFcmToken(
        serverUrl: serverUrl,
        deviceId: deviceId,
        deviceToken: deviceToken,
        fcmToken: newToken,
      );
    });

    void triggerReconnect() {
      if (onReconnect != null) {
        onReconnect();
      } else {
        service.invoke('reconnect');
      }
    }

    // Foreground FCM data message — trigger socket reconnect directly in this
    // isolate (service.invoke sends to the UI isolate, not back to onStart).
    await _onMessageSub?.cancel();
    _onMessageSub = FirebaseMessaging.onMessage.listen((message) {
      if (message.data['type'] == 'gallery_wake') {
        triggerReconnect();
      }
    });

    // Background (not terminated) — FCM delivers the notification to the tray.
    // The background isolate is already running so the background handler
    // (firebaseMessagingBackgroundHandler) fires and sends 'reconnect', but
    // we also listen here in case the OS routes the message to this isolate.
    await _onMessageOpenedSub?.cancel();
    _onMessageOpenedSub = FirebaseMessaging.onMessageOpenedApp.listen((message) {
      if (message.data['type'] == 'gallery_wake') {
        triggerReconnect();
      }
    });

    // Handle the case where tapping the FCM notification launched the app
    // from a fully terminated state — by the time we get here the background
    // service is already running, so just trigger a reconnect.
    final initial = await FirebaseMessaging.instance.getInitialMessage();
    if (initial != null && initial.data['type'] == 'gallery_wake') {
      triggerReconnect();
    }
  } catch (e) {
    // FCM failure must not crash the socket service.
    print('[FCM] initFcmHandler error: $e');
  }
}

/// Top-level background FCM handler.
/// Called by Firebase when a data message arrives and the app is terminated.
/// Must be a top-level (not class) function annotated with vm:entry-point.
@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  if (Firebase.apps.isEmpty) {
    await Firebase.initializeApp();
  }

  if (message.data['type'] == 'gallery_wake') {
    try {
      final bgService = FlutterBackgroundService();
      final isRunning = await bgService.isRunning();
      if (isRunning) {
        // Background isolate is alive — tell it to reconnect.
        bgService.invoke('reconnect');
      } else {
        // Service was killed — restart it; onStart() will call socket.connect().
        await bgService.startService();
      }
    } catch (e) {
      print('[FCM] Background wake service start failed: $e');
    }
  }
}

Future<bool> _registerFcmToken({
  required String serverUrl,
  required String deviceId,
  required String deviceToken,
  required String fcmToken,
}) async {
  try {
    final uri = Uri.parse('$serverUrl${ApiRoutes.devicesFcmToken(deviceId)}');
    final response = await http.put(
      uri,
      headers: {
        'Content-Type': 'application/json',
        'x-device-token': deviceToken,
      },
      body: jsonEncode({'fcmToken': fcmToken}),
    );
    if (response.statusCode == 200) {
      print('[FCM] Token registered successfully');
      return true;
    }
    print('[FCM] Token registration failed (${response.statusCode}): ${response.body}');
    return false;
  } catch (e) {
    print('[FCM] Token registration error: $e');
    return false;
  }
}
