import 'package:flutter_test/flutter_test.dart';
import 'package:kiyometaapp/navigation_policy.dart';

void main() {
  const origin = 'https://kiyometa.example';
  bool trusted(String url, {bool development = false, String app = origin}) =>
      isTrustedAppUrl(url, app, allowDevelopmentHttp: development);

  test('allows application paths and rejects different origins', () {
    expect(trusted('$origin/orders?tab=1'), isTrue);
    for (final url in [
      'https://kiyometa.example.attacker.invalid',
      'https://attacker.invalid',
      'https://kiyometa.example:444',
      'http://kiyometa.example',
      'https://attacker@kiyometa.example',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'data:text/html,test',
    ]) {
      expect(trusted(url), isFalse, reason: url);
    }
  });

  test('local HTTP requires a development build', () {
    const local = 'http://127.0.0.1:5173';
    expect(trusted(local, app: local), isFalse);
    expect(trusted('$local/orders', app: local, development: true), isTrue);
    expect(
      trusted(
        'http://example.com',
        app: 'http://example.com',
        development: true,
      ),
      isFalse,
    );
  });
}
