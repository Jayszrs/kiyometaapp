// The native bridge must only be available to the configured application.
bool isTrustedAppUrl(
  String candidate,
  String appUrl, {
  required bool allowDevelopmentHttp,
}) {
  final expected = Uri.tryParse(appUrl);
  final target = Uri.tryParse(candidate);
  if (expected == null || target == null || expected.host.isEmpty) return false;
  if (target.userInfo.isNotEmpty || expected.userInfo.isNotEmpty) return false;
  final secure = expected.scheme == 'https';
  final localDevelopment =
      allowDevelopmentHttp &&
      expected.scheme == 'http' &&
      const {
        'localhost',
        '127.0.0.1',
        '10.0.2.2',
        '::1',
      }.contains(expected.host);
  if (!secure && !localDevelopment) return false;
  return target.scheme == expected.scheme &&
      target.host == expected.host &&
      target.port == expected.port;
}
