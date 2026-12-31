import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show kIsWeb, kReleaseMode;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'navigation_policy.dart';

// The tablet runner maps this emulator-local port to the Vite server on the
// development PC with `adb reverse`, so this URL does not depend on Wi-Fi IPs.
// Release builds use the production domain unless APP_URL is set explicitly.
const String kServerUrl = String.fromEnvironment(
  'APP_URL',
  defaultValue: kReleaseMode
      ? 'https://app.kiyometa.co.jp'
      : 'http://127.0.0.1:5173',
);

// Native capabilities the embedded web app calls through the KiyometaAndroid
// JavaScript channel: saving exports (CSV/Excel) and printing documents.
const MethodChannel _bridge = MethodChannel('com.example.kiyometaapp/bridge');
final GlobalKey<ScaffoldMessengerState> _messengerKey =
    GlobalKey<ScaffoldMessengerState>();

void main() {
  if (!isTrustedAppUrl(
    kServerUrl,
    kServerUrl,
    allowDevelopmentHttp: !kReleaseMode,
  )) {
    throw StateError(
      'APP_URL must use HTTPS. Local HTTP is only allowed in development.',
    );
  }
  runApp(const KiyometaApp());
}

class KiyometaApp extends StatelessWidget {
  const KiyometaApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Kiyometa Order Management',
      debugShowCheckedModeBanner: false,
      scaffoldMessengerKey: _messengerKey,
      theme: ThemeData(
        colorSchemeSeed: const Color(0xFF1A3458),
        useMaterial3: true,
      ),
      home: const WebViewHome(),
    );
  }
}

class WebViewHome extends StatefulWidget {
  const WebViewHome({super.key});

  @override
  State<WebViewHome> createState() => _WebViewHomeState();
}

class _WebViewHomeState extends State<WebViewHome> with WidgetsBindingObserver {
  late final WebViewController _controller;
  bool _loading = true;
  String? _error;
  bool _pageLoaded = false;
  Timer? _loadTimer;
  bool _loadFailed = false;

  void _beginPageLoad() {
    if (!mounted) return;
    _loadTimer?.cancel();
    setState(() {
      _loading = true;
      _error = null;
      _loadFailed = false;
      _pageLoaded = false;
    });
    // A missing WebView completion callback must never leave a spinner forever.
    _loadTimer = Timer(const Duration(seconds: 20), () {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error =
            'The page is taking longer to load. Check your connection. '
            'You can keep using any content already shown, or retry.';
      });
    });
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final controller = WebViewController()
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (request) =>
              isTrustedAppUrl(
                request.url,
                kServerUrl,
                allowDevelopmentHttp: !kReleaseMode,
              )
              ? NavigationDecision.navigate
              : NavigationDecision.prevent,
          onPageStarted: (_) => _beginPageLoad(),
          onPageFinished: (_) {
            if (!mounted) return;
            _loadTimer?.cancel();
            setState(() {
              _loading = false;
              _pageLoaded = !_loadFailed;
              if (!_loadFailed) _error = null;
            });
          },
          onWebResourceError: (error) {
            // An API/image failure must not replace the live WebView and its
            // draft fields with a page-load error screen.
            if (error.isForMainFrame != true || !mounted) return;
            _loadTimer?.cancel();
            setState(() {
              _loadFailed = true;
              _loading = false;
              _error =
                  'The page could not be loaded. Check your connection and retry.';
            });
          },
        ),
      );

    // Android WebView has no built-in <input type="file"> handler. Without this
    // the "Upload document" and "Take photo" buttons in the quotation scan do
    // nothing. Other platforms (web/Windows) let the host browser handle it.
    final platform = controller.platform;
    if (!kIsWeb && platform is AndroidWebViewController) {
      // File inputs are opened from a file:// URI for the camera. WebView blocks
      // file:// access by default when targeting API 30+.
      platform.setAllowFileAccess(true);
      platform.setAllowContentAccess(true);
      platform.setOnShowFileSelector(_handleFileSelector);
    }

    // The KiyometaAndroid channel is the native bridge the embedded web app
    // calls to save exports (CSV/Excel) and print documents.
    controller.addJavaScriptChannel(
      'KiyometaAndroid',
      onMessageReceived: _onBridgeMessage,
    );

    _controller = controller;
    _beginPageLoad();
    controller.loadRequest(Uri.parse(kServerUrl));
  }

  Future<void> _onBridgeMessage(JavaScriptMessage message) async {
    final currentUrl = await _controller.currentUrl();
    if (currentUrl == null ||
        !isTrustedAppUrl(
          currentUrl,
          kServerUrl,
          allowDevelopmentHttp: !kReleaseMode,
        )) {
      return;
    }
    if (message.message.length > 40 * 1024 * 1024) {
      return;
    }
    Map<String, dynamic> data;
    try {
      data = jsonDecode(message.message) as Map<String, dynamic>;
    } catch (_) {
      return;
    }

    final action = data['action'];
    try {
      switch (action) {
        case 'download':
          final fileName = data['fileName'] as String? ?? 'kiyometa-download';
          final mimeType =
              data['mimeType'] as String? ?? 'application/octet-stream';
          final encoded = data['base64'] as String? ?? '';
          final location = await _bridge.invokeMethod<String>('saveFile', {
            'fileName': fileName,
            'mimeType': mimeType,
            'bytes': base64Decode(encoded),
          });
          _showMessage('Saved to ${location ?? fileName}');
          break;
        case 'print':
          await _bridge.invokeMethod<void>('print', {
            'html': data['html'] as String? ?? '',
            'jobName': data['jobName'] as String? ?? 'Kiyometa',
            'baseUrl': data['baseUrl'] as String?,
          });
          _showMessage('Opening the print dialog…');
          break;
        default:
          break;
      }
    } catch (error) {
      _showMessage('Action failed: $error');
    }
  }

  void _showMessage(String text) {
    _messengerKey.currentState?.showSnackBar(SnackBar(content: Text(text)));
  }

  Future<List<String>> _handleFileSelector(FileSelectorParams params) async {
    try {
      final sources = <String>[];
      if (params.isCaptureEnabled) {
        final XFile? shot = await ImagePicker().pickImage(
          source: ImageSource.camera,
          imageQuality: 90,
        );
        if (shot != null) sources.add(shot.path);
      } else {
        final extensions = _extensionsFor(params.acceptTypes);
        if (params.mode == FileSelectorMode.openMultiple) {
          final files = await FilePicker.pickFiles(
            type: extensions == null ? FileType.any : FileType.custom,
            allowedExtensions: extensions,
          );
          sources.addAll(files.map((file) => file.path).whereType<String>());
        } else {
          final file = await FilePicker.pickFile(
            type: extensions == null ? FileType.any : FileType.custom,
            allowedExtensions: extensions,
          );
          if (file?.path != null) sources.add(file!.path!);
        }
      }

      final isQuotation = params.isCaptureEnabled || params.acceptTypes.any(
        (type) => type == '.pdf' || type == 'application/pdf',
      );
      final readable = await Future.wait(sources.map((source) =>
        _webviewReadablePath(source, maxDimension: isQuotation ? 2400 : 1600),
      ));
      return readable.map((path) => Uri.file(path).toString()).toList();
    } catch (_) {
      return const <String>[];
    }
  }

  static const List<List<int>> _heifBrands = [
    [0x68, 0x65, 0x69, 0x63], // heic
    [0x68, 0x65, 0x69, 0x78], // heix
    [0x68, 0x65, 0x76, 0x63], // hevc
    [0x68, 0x65, 0x76, 0x78], // hevx
    [0x6d, 0x69, 0x66, 0x31], // mif1
    [0x6d, 0x73, 0x66, 0x31], // msf1
  ];

  static bool _bytesEqual(List<int> a, List<int> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  static bool _isHeifContainer(Uint8List bytes) {
    if (bytes.length < 12) return false;
    // ISO BMFF: 4-byte size, then 'ftyp' at offset 4.
    if (bytes[4] != 0x66 ||
        bytes[5] != 0x74 ||
        bytes[6] != 0x79 ||
        bytes[7] != 0x70) {
      return false;
    }
    final brand = bytes.sublist(8, 12);
    return _heifBrands.any((b) => _bytesEqual(b, brand));
  }

  // Camera photos (up to ~12 MP) crash the WebView renderer under the memory
  // pressure of this low-RAM tablet, which wipes the editor state and reloads
  // the page. Galaxy cameras also save HEIC by default, which Chromium's
  // WebView cannot decode. Decode through the platform codec, downscaling to a
  // dimension the editor can handle, and re-wrap as PNG before handing the path
  // to the WebView. Files that are not oversized or unreadable pass through.
  Future<String> _webviewReadablePath(
    String sourcePath, {
    required int maxDimension,
  }) async {
    try {
      final bytes = await File(sourcePath).readAsBytes();
      final isHeif = _isHeifContainer(bytes);

      final buffer = await ui.ImmutableBuffer.fromUint8List(bytes);
      final ui.ImageDescriptor descriptor;
      try {
        descriptor = await ui.ImageDescriptor.encoded(buffer);
      } catch (_) {
        buffer.dispose();
        return sourcePath; // Not a decodable image (e.g. PDF) - pass through.
      }
      final width = descriptor.width;
      final height = descriptor.height;
      final longest = math.max(width, height);
      final needsDownscale = longest > maxDimension;
      if (!isHeif && !needsDownscale) {
        descriptor.dispose();
        buffer.dispose();
        return sourcePath;
      }
      final scale = needsDownscale ? maxDimension / longest : 1.0;
      descriptor.dispose();
      buffer.dispose();

      final codec = await ui.instantiateImageCodec(
        bytes,
        targetWidth: (width * scale).round(),
        targetHeight: (height * scale).round(),
      );
      final ByteData? data;
      try {
        final frame = await codec.getNextFrame();
        try {
          data = await frame.image.toByteData(format: ui.ImageByteFormat.png);
        } finally {
          frame.image.dispose();
        }
      } finally {
        codec.dispose();
      }
      if (data == null) return sourcePath;
      final target = File('$sourcePath.decoded.png');
      await target.writeAsBytes(
        data.buffer.asUint8List(data.offsetInBytes, data.lengthInBytes),
      );
      return target.path;
    } catch (_) {
      return sourcePath;
    }
  }

  List<String>? _extensionsFor(List<String> acceptTypes) {
    if (acceptTypes.isEmpty || acceptTypes.contains('*/*')) {
      return null;
    }

    final extensions = <String>{};
    for (final type in acceptTypes) {
      final value = type.toLowerCase();
      if (value == 'application/pdf' || value == '.pdf') {
        extensions.add('pdf');
      } else if (value == 'application/json' || value == '.json') {
        extensions.add('json');
      } else if (value == '.mp4' || value == 'video/mp4') {
        extensions.add('mp4'); // Some shares append this to HEIF still photos.
      } else if (value.startsWith('image/')) {
        extensions.addAll(const ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic']);
      } else if (value == 'application/msword') {
        extensions.add('doc');
      } else if (value ==
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        extensions.add('docx');
      }
    }

    return extensions.isEmpty ? null : extensions.toList();
  }

  @override
  void dispose() {
    _loadTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  // While the app is backgrounded the WebView is frozen, so the web app's own
  // focus/visibility listeners never fire and it can keep showing stale data
  // until the next poll. Push a resume event (matching the "kiyometa-resume"
  // listener in App.tsx) so the web app refetches on return to foreground.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || !_pageLoaded) return;
    try {
      _controller.runJavaScript(
        "window.dispatchEvent(new Event('kiyometa-resume'))",
      );
    } catch (_) {
      // WebView not ready for scripting; the poll and visibility listeners cover it.
    }
  }

  Future<void> _reload() async {
    _beginPageLoad();
    await _controller.reload();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: Stack(
          children: [
            WebViewWidget(controller: _controller),
            if (_loading)
              const Positioned(
                top: 0,
                left: 0,
                right: 0,
                child: IgnorePointer(
                  child: LinearProgressIndicator(minHeight: 2),
                ),
              ),
            if (_error != null)
              Positioned(
                bottom: 8,
                left: 8,
                right: 8,
                child: Material(
                  elevation: 3,
                  color: const Color(0xFFFFFBEB),
                  borderRadius: BorderRadius.circular(4),
                  child: Padding(
                    padding: const EdgeInsets.all(12),
                    child: Row(
                      children: [
                        Expanded(child: Text(_error!)),
                        TextButton(
                          onPressed: _reload,
                          child: const Text('Retry'),
                        ),
                        IconButton(
                          tooltip: 'Close',
                          onPressed: () => setState(() => _error = null),
                          icon: const Icon(Icons.close),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
