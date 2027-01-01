import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:safedrop_glass/main.dart';

Map<String, String> mockScan() => {'https://192.168.2.3:8900/portal': '办公室电脑'};

void main() {
  test('manual endpoints only accept local IPv4 and HTTPS ports', () {
    expect(portal('192.168.0.3').toString(), 'https://192.168.0.3:8900/portal');
    expect(portal('10.0.0.7:9443')?.port, 9443);
    for (final bad in [
      '127.0.0.1',
      '8.8.8.8',
      '192.168.1.2:65536',
      '10.0.0.1/other',
      '172.32.1.3',
      '10.0.0.1:0',
    ]) {
      expect(portal(bad), isNull);
    }
  });
  testWidgets('compact layout, appearance and manual connection', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(320, 780);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final calls = <String>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(channel, (
      call,
    ) async {
      calls.add(call.method == 'open' ? call.arguments as String : call.method);
      return null;
    });
    await tester.pumpWidget(const GlassApp(light: false, scan: mockScan));
    await tester.tap(find.text('白蓝'));
    await tester.pump();
    expect(find.text('黑色'), findsOneWidget);
    await tester.tap(find.byTooltip('主题色调'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('薄荷'));
    await tester.pumpAndSettle();
    expect(calls, contains('tone'));
    await tester.enterText(find.byType(TextField), '192.168.2.3');
    await tester.ensureVisible(find.text('打开传输门户'));
    await tester.tap(find.text('打开传输门户'));
    await tester.pump();
    expect(calls, contains('https://192.168.2.3:8900/portal'));
    expect(tester.takeException(), isNull);
  });
}
