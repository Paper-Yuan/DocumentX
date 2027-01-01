import 'dart:convert';
import 'dart:ffi' hide Size;
import 'dart:io';
import 'dart:isolate';
import 'dart:ui' as ui;
import 'package:ffi/ffi.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

const channel = MethodChannel('safedrop/lan');

Map<String, String> discover() {
  final lib = DynamicLibrary.open('libsafedrop_lan.so');
  final scan = lib
      .lookupFunction<Pointer<Utf8> Function(), Pointer<Utf8> Function()>(
        'discover',
      );
  final free = lib
      .lookupFunction<
        Void Function(Pointer<Utf8>),
        void Function(Pointer<Utf8>)
      >('release_devices');
  final data = scan();
  if (data == nullptr) throw const SocketException('UDP unavailable');
  try {
    return Map<String, String>.from(jsonDecode(data.toDartString()) as Map);
  } finally {
    free(data);
  }
}

Uri? portal(String input) {
  final parts = input.trim().split(':');
  if (parts.length > 2) return null;
  final ip = InternetAddress.tryParse(parts.first);
  if (ip == null || ip.type != InternetAddressType.IPv4) return null;
  final octets = ip.rawAddress;
  if (!(octets[0] == 10 ||
      octets[0] == 192 && octets[1] == 168 ||
      octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31))
    return null;
  final port = parts.length == 1 ? 8900 : int.tryParse(parts.last);
  if (port == null || port < 1 || port > 65535) return null;
  return Uri(scheme: 'https', host: ip.address, port: port, path: '/portal');
}

const tones = [
  ('默认', 0xff134da8, 0xffffffff),
  ('海蓝', 0xff1254b0, 0xff91c6ff),
  ('薄荷', 0xff006655, 0xff76e2c3),
  ('鸢紫', 0xff6239af, 0xffc5adff),
  ('玫瑰', 0xff9b3159, 0xffffb3cf),
  ('琥珀', 0xff8c4706, 0xffffcd83),
];

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(
    GlassApp(
      tone: await channel.invokeMethod<int>('loadTone') ?? 0,
      light: await channel.invokeMethod<bool>('load') ?? false,
    ),
  );
}

class GlassApp extends StatefulWidget {
  const GlassApp({
    super.key,
    required this.light,
    this.tone = 0,
    this.scan = discover,
  });
  final bool light;
  final int tone;
  final Map<String, String> Function() scan;
  @override
  State<GlassApp> createState() => _GlassAppState();
}

class _GlassAppState extends State<GlassApp> {
  late bool light = widget.light;
  late int tone = widget.tone.clamp(0, tones.length - 1);
  final input = TextEditingController();
  Map<String, String> peers = {};
  bool busy = false;
  String? error;
  final messages = GlobalKey<ScaffoldMessengerState>();
  @override
  void initState() {
    super.initState();
    refresh();
  }

  @override
  void dispose() {
    input.dispose();
    super.dispose();
  }

  Future<void> refresh() async {
    if (busy) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await channel.invokeMethod('listen');
      final fn = widget.scan;
      peers = await Isolate.run(fn);
    } catch (_) {
      peers = {};
      error = '无法监听局域网，可手动输入电脑地址。';
    } finally {
      try {
        await channel.invokeMethod('stop');
      } on PlatformException catch (_) {}
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> open(String address) async {
    final url = portal(address);
    if (url == null) {
      notice('请输入局域网 IPv4 地址和有效端口');
      return;
    }
    try {
      await channel.invokeMethod('open', url.toString());
    } on PlatformException catch (_) {
      notice('没有可用的浏览器');
    }
  }

  void notice(String text) =>
      messages.currentState?.showSnackBar(SnackBar(content: Text(text)));
  @override
  Widget build(BuildContext context) {
    final ink = light ? const Color(0xff10284c) : const Color(0xfff4f7ff);
    final accent = Color(light ? tones[tone].$2 : tones[tone].$3);
    final sub = light ? const Color(0xff38567b) : const Color(0xffbcc7d6);
    Widget glass(List<Widget> children) => ClipRRect(
      borderRadius: BorderRadius.circular(24),
      child: BackdropFilter(
        filter: ui.ImageFilter.blur(sigmaX: 18, sigmaY: 18),
        child: Container(
          padding: const EdgeInsets.all(20),
          decoration: BoxDecoration(
            color: light ? const Color(0xb3ffffff) : const Color(0xaa11151b),
            border: Border.all(
              color: Colors.white.withValues(alpha: light ? 0.9 : 0.17),
            ),
            borderRadius: BorderRadius.circular(24),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: children,
          ),
        ),
      ),
    );
    Widget title(String text) => Text(
      text,
      style: TextStyle(color: ink, fontSize: 19, fontWeight: FontWeight.w700),
    );
    Widget note(String text) =>
        Text(text, style: TextStyle(color: sub, fontSize: 14, height: 1.6));
    const gap = SizedBox(height: 16);
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      scaffoldMessengerKey: messages,
      themeAnimationDuration: Duration.zero,
      theme: ThemeData(
        brightness: light ? Brightness.light : Brightness.dark,
        colorSchemeSeed: Color(tones[tone].$2),
        fontFamilyFallback: const ['Noto Sans CJK SC', 'sans-serif'],
        splashFactory: NoSplash.splashFactory,
      ),
      home: Scaffold(
        body: DecoratedBox(
          decoration: BoxDecoration(
            gradient: RadialGradient(
              center: const Alignment(.95, -.65),
              radius: 1.4,
              colors: tone != 0
                  ? [
                      Color.lerp(
                        Color(tones[tone].$3),
                        light ? Colors.white : Colors.black,
                        light ? 0.3 : 0.67,
                      )!,
                      light ? const Color(0xffeaf3ff) : const Color(0xff060709),
                    ]
                  : light
                  ? const [Color(0xff96c4ff), Color(0xffeaf3ff)]
                  : const [Color(0xff3b4558), Color(0xff060709)],
            ),
          ),
          child: SafeArea(
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 580),
                child: ListView(
                  padding: const EdgeInsets.all(20),
                  children: [
                    Row(
                      children: [
                        Icon(Icons.layers_outlined, color: accent),
                        const SizedBox(width: 8),
                        Expanded(
                          child: FittedBox(
                            fit: BoxFit.scaleDown,
                            alignment: Alignment.centerLeft,
                            child: title('SafeDrop'),
                          ),
                        ),
                        PopupMenuButton<int>(
                          tooltip: '主题色调',
                          icon: Icon(Icons.palette_outlined, color: accent),
                          initialValue: tone,
                          popUpAnimationStyle: AnimationStyle.noAnimation,
                          onSelected: (value) {
                            setState(() => tone = value);
                            channel.invokeMethod('tone', tone);
                          },
                          itemBuilder: (_) => [
                            for (int i = 0; i < tones.length; i++)
                              PopupMenuItem(
                                value: i,
                                child: Row(
                                  children: [
                                    Icon(
                                      i == tone
                                          ? Icons.check_circle
                                          : Icons.circle,
                                      color: Color(
                                        light ? tones[i].$2 : tones[i].$3,
                                      ),
                                    ),
                                    const SizedBox(width: 12),
                                    Text(tones[i].$1),
                                  ],
                                ),
                              ),
                          ],
                        ),

                        TextButton.icon(
                          style: TextButton.styleFrom(foregroundColor: accent),
                          onPressed: () {
                            setState(() => light = !light);
                            channel.invokeMethod('theme', light);
                          },
                          icon: Icon(
                            light
                                ? Icons.dark_mode_outlined
                                : Icons.light_mode_outlined,
                          ),
                          label: Text(light ? '黑色' : '白蓝'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 28),
                    Text(
                      '设备与传输',
                      style: TextStyle(
                        fontSize: 29,
                        fontWeight: FontWeight.bold,
                        color: ink,
                      ),
                    ),
                    gap,
                    glass([
                      Row(
                        children: [
                          Expanded(child: title('附近的电脑')),
                          IconButton(
                            tooltip: '重新查找',
                            onPressed: busy ? null : refresh,
                            icon: const Icon(Icons.refresh),
                          ),
                        ],
                      ),
                      if (peers.isEmpty) ...[
                        gap,
                        Icon(Icons.radar, size: 68, color: accent),
                        gap,
                        Center(child: title(busy ? '正在查找设备…' : '未发现电脑')),
                        gap,
                        note(error ?? '手机和电脑需连接同一 Wi-Fi，并在电脑上打开 SafeDrop。'),
                      ],
                      for (final item in peers.entries)
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          leading: const Icon(Icons.desktop_windows_outlined),
                          title: Text(
                            item.value,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                          subtitle: Text(Uri.parse(item.key).authority),
                          trailing: const Icon(Icons.open_in_browser),
                          onTap: () => open(Uri.parse(item.key).authority),
                        ),
                    ]),
                    gap,
                    glass([
                      title('手动连接'),
                      gap,
                      TextField(
                        controller: input,
                        autocorrect: false,
                        keyboardType: TextInputType.url,
                        onSubmitted: open,
                        decoration: const InputDecoration(
                          labelText: '电脑 IP 与 HTTPS 端口',
                          hintText: '192.168.1.10:8900',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      gap,
                      FilledButton.icon(
                        style: FilledButton.styleFrom(
                          backgroundColor: accent,
                          foregroundColor: light ? Colors.white : Colors.black,
                          minimumSize: const Size(0, 50),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(14),
                          ),
                        ),
                        onPressed: () => open(input.text),
                        icon: const Icon(Icons.open_in_browser),
                        label: const Text('打开传输门户'),
                      ),
                    ]),
                    gap,
                    note(
                      '在浏览器中输入电脑显示的配对码，即可收发文件。连接前请核对电脑地址，默认 HTTPS 端口为 8900。',
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
