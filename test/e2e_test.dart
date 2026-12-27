/// The pi plugin as BaoCode runs it: installed from its folder by BaoCode's
/// own installer, set up through its settings, and spoken to through the
/// host's transport, runner and the installed pi, against a model server of
/// this test's own. Run in the BaoCode checkout:
///   BUN=<bun> PI_PLUGIN=<folder> flutter test <this file>
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:bao_agent/bao_agent.dart' show SessionStore;
import 'package:baocode/kernel/claude_code/claude_code_transport.dart';
import 'package:baocode/kernel/kernel_types.dart';
import 'package:baocode/kernel/plugins/bun_runtime_io.dart';
import 'package:baocode/kernel/plugins/kernel_plugin_manager_io.dart';
import 'package:baocode/kernel/plugins/plugin_claude_transport.dart';
import 'package:baocode/kernel/plugins/plugin_runtime_assets.dart';
import 'package:baocode/kernel/plugins/plugin_runtime_assets_io.dart';
import 'package:baocode/kernel/plugins/plugin_source.dart';
import 'package:baocode/models/secret_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;

typedef _Asked = ({String path, Map<String, String> auth, String body});

/// Answers each protocol's streaming request with the text `pong`; in Chat
/// Completions, a message of `WRITE <file>` first with a call that writes it.
String _answer(String path, String body) {
  String events(List<Map<String, Object?>> list, {bool named = false}) => [
    for (final e in list)
      '${named ? 'event: ${e['type']}\n' : ''}data: ${jsonEncode(e)}\n\n',
  ].join();
  if (path.endsWith('/messages')) {
    return events(named: true, [
      {
        'type': 'message_start',
        'message': {
          'id': 'm',
          'type': 'message',
          'role': 'assistant',
          'model': 'x',
          'content': <Object?>[],
          'usage': {'input_tokens': 7, 'output_tokens': 1},
        },
      },
      {
        'type': 'content_block_start',
        'index': 0,
        'content_block': {'type': 'text', 'text': ''},
      },
      {
        'type': 'content_block_delta',
        'index': 0,
        'delta': {'type': 'text_delta', 'text': 'pong'},
      },
      {'type': 'content_block_stop', 'index': 0},
      {
        'type': 'message_delta',
        'delta': {'stop_reason': 'end_turn'},
        'usage': {'output_tokens': 2},
      },
      {'type': 'message_stop'},
    ]);
  }
  if (path.endsWith('/responses')) {
    final item = {
      'type': 'message',
      'id': 'i',
      'role': 'assistant',
      'status': 'completed',
      'content': [
        {'type': 'output_text', 'text': 'pong', 'annotations': <Object?>[]},
      ],
    };
    return events(named: true, [
      {
        'type': 'response.created',
        'response': {'id': 'r', 'status': 'in_progress'},
      },
      {
        'type': 'response.output_item.added',
        'output_index': 0,
        'item': {...item, 'status': 'in_progress', 'content': <Object?>[]},
      },
      {
        'type': 'response.content_part.added',
        'item_id': 'i',
        'output_index': 0,
        'content_index': 0,
        'part': {'type': 'output_text', 'text': '', 'annotations': <Object?>[]},
      },
      {
        'type': 'response.output_text.delta',
        'item_id': 'i',
        'output_index': 0,
        'content_index': 0,
        'delta': 'pong',
      },
      {'type': 'response.output_item.done', 'output_index': 0, 'item': item},
      {
        'type': 'response.completed',
        'response': {
          'id': 'r',
          'status': 'completed',
          'output': [item],
          'usage': {'input_tokens': 7, 'output_tokens': 2, 'total_tokens': 9},
        },
      },
    ]);
  }
  if (path.contains('streamGenerateContent')) {
    return events([
      {
        'candidates': [
          {
            'content': {
              'role': 'model',
              'parts': [
                {'text': 'pong'},
              ],
            },
            'finishReason': 'STOP',
          },
        ],
        'usageMetadata': {
          'promptTokenCount': 7,
          'candidatesTokenCount': 2,
          'totalTokenCount': 9,
        },
      },
    ]);
  }
  Map<String, Object?> chunk(Map<String, Object?> delta, String? finish) => {
    'id': 'c',
    'object': 'chat.completion.chunk',
    'created': 1,
    'model': 'x',
    'choices': [
      {'index': 0, 'delta': delta, 'finish_reason': finish},
    ],
  };
  final file = RegExp(r'WRITE (\S+\.txt)').firstMatch(body)?.group(1);
  if (file != null && !body.contains('"role":"tool"')) {
    final call = {
      'index': 0,
      'id': 'call_1',
      'type': 'function',
      'function': {
        'name': 'write',
        'arguments': jsonEncode({'path': file, 'content': 'one\nTWO\n3\n4\n'}),
      },
    };
    return '${events([
      chunk({
        'role': 'assistant',
        'tool_calls': [call],
      }, null),
      chunk({}, 'tool_calls'),
    ])}data: [DONE]\n\n';
  }
  return '${events([
    chunk({'role': 'assistant', 'content': 'pong'}, null),
    {
      ...chunk({}, 'stop'),
      'usage': {'prompt_tokens': 7, 'completion_tokens': 2, 'total_tokens': 9},
    },
  ])}data: [DONE]\n\n';
}

void main() {
  final env = Platform.environment;
  late Directory temp;
  late HttpServer server;
  late IoKernelPluginManager manager;
  ClaudeCodeTransport? transport;
  final asked = <_Asked>[];

  /// Holds the model's answers back until completed.
  Completer<void>? hold;
  final out = <Map<String, Object?>>[];

  setUp(() async {
    asked.clear();
    out.clear();
    hold = null;
    temp = await Directory.systemTemp.createTemp('pi_e2e_');
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    server.listen((request) async {
      final body = await utf8.decoder.bind(request).join();
      asked.add((
        path: request.uri.path,
        auth: {
          for (final name in ['authorization', 'x-api-key', 'x-goog-api-key'])
            name: ?request.headers.value(name),
        },
        body: body,
      ));
      await hold?.future;
      request.response.headers.set('content-type', 'text/event-stream');
      request.response.write(_answer(request.uri.path, body));
      await request.response.close();
    });
    final kernels = p.join(temp.path, 'kernels');
    manager = IoKernelPluginManager(
      kernelsDir: kernels,
      logsDir: p.join(temp.path, 'logs'),
      dataDir: temp.path,
      secrets: MemorySecretStore(),
      bun: IoBunRuntime(
        root: p.join(temp.path, 'bun'),
        environment: () async => env,
      )..configuredPath = env['BUN'],
      runtimeAssets: IoPluginRuntimeAssets(
        kernelsDir: kernels,
        environment: {
          ...env,
          PluginRuntimeAssets.envOverrideKey: p.join(
            Directory.current.path,
            'kernels',
          ),
        },
      ),
      environment: () async => env,
    );
    await manager.initialize();
    // What the install dialog does with a folder; it links one by default.
    final source = PluginSource.parse(env['PI_PLUGIN']!) as LocalPluginSource;
    final record = await manager.install(source.copyWith(link: true));
    expect(record.id, 'pi');
  });

  tearDown(() async {
    transport?.close();
    transport = null;
    await manager.disposeAll();
    manager.dispose();
    await server.close(force: true);
    try {
      await temp.delete(recursive: true);
    } on FileSystemException {
      // A log still open on Windows.
    }
  });

  Future<void> start(
    String? model, {
    String session = 'e2e',
    String? file,
    SessionStore? store,
  }) async {
    transport = await PluginClaudeTransport.start(
      ClaudeLaunch(cwd: temp.path, pluginId: 'pi', model: model),
      pluginId: 'pi',
      label: 'Pi',
      store:
          store ?? SessionStore(sessionId: session, cwd: temp.path, file: file),
      createKernel: (context) => manager.createSession('pi', context)!,
    );
    transport!.messages.listen((m) {
      out.add(m);
      if (m['type'] != 'control_request') return;
      transport!.write({
        'type': 'control_response',
        'response': {
          'subtype': 'success',
          'request_id': m['request_id'],
          'response': <String, Object?>{},
        },
      });
    });
    transport!.write({
      'type': 'control_request',
      'request_id': 'init',
      'request': {'subtype': 'initialize'},
    });
  }

  Future<Map<String, Object?>> say(String text, {String? uuid}) async {
    int results() => out.where((m) => m['type'] == 'result').length;
    final before = results();
    transport!.write({
      'type': 'user',
      'uuid': ?uuid,
      'message': {'role': 'user', 'content': text},
    });
    for (var i = 0; i < 2000 && results() == before; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(results(), before + 1, reason: '$out');
    return out.lastWhere((m) => m['type'] == 'result');
  }

  Future<void> fill(Map<String, Object?> values) => manager.updateConfig('pi', {
    'baseUrl': 'http://127.0.0.1:${server.port}',
    ...values,
  });

  test('its settings, health and models', () async {
    expect((await manager.checkHealth('pi')).status, KernelHealthStatus.ready);
    await fill({
      'protocol': 'anthropic',
      'apiKey': 'sk-e2e',
      'models': 'claude-opus-5-6, my-model=200000',
    });
    expect(manager.configOf('pi').values, isNot(contains('sk-e2e')));
    expect(await manager.secretsOf('pi'), {'apiKey': 'sk-e2e'});
    await manager.refreshPluginModels('pi');
    expect(
      [for (final m in manager.cachedModelsOf('pi')) m.id],
      ['claude-opus-5-6', 'my-model'],
    );
  });

  test(
    'the list follows the enabled models, whether pi starts or not',
    () async {
      List<String> ids() => [
        for (final m in manager.cachedModelsOf('pi')) m.id,
      ];
      // As the model menu does each time it is opened.
      Future<void> open() async {
        final watch = Stopwatch()..start();
        await manager.refreshPluginModels('pi', refresh: false);
        expect(watch.elapsed, lessThan(const Duration(seconds: 3)));
        expect(manager.modelLoadError('pi'), isNull);
      }

      await fill({'apiKey': 'k', 'models': 'a, b'});
      await open();
      expect(ids(), ['a', 'b']);
      await fill({'models': 'b, c'});
      await open();
      expect(ids(), ['b', 'c']);
      // Bun is no pi: it ends at once.
      await fill({'binaryPath': env['BUN'], 'models': 'b, c, d'});
      await open();
      expect(ids(), ['b', 'c', 'd']);
      await fill({'models': null});
      await open();
      expect(ids(), isEmpty);
      expect(manager.hasNoModels('pi'), isTrue);
      await fill({'models': 'e'});
      await open();
      expect(ids(), ['e']);
      expect(manager.hasNoModels('pi'), isFalse);
    },
  );

  test('speaks each protocol, in one conversation', () async {
    await start(null);
    expect((await say('early'))['is_error'], true);
    expect(jsonEncode(out), contains('API'));
    expect(asked, isEmpty);
    final wrong = <String>[];
    for (final (protocol, path, auth) in [
      ('anthropic', '/v1/messages', {'x-api-key': 'k-anthropic'}),
      (
        'openaiChat',
        '/v1/chat/completions',
        {'authorization': 'Bearer k-openaiChat'},
      ),
      (
        'openaiResponses',
        '/v1/responses',
        {'authorization': 'Bearer k-openaiResponses'},
      ),
      (
        'gemini',
        '/v1beta/models/vendor/x:streamGenerateContent',
        {'x-goog-api-key': 'k-gemini'},
      ),
    ]) {
      await fill({
        'protocol': protocol,
        'apiKey': 'k-$protocol',
        'models': 'vendor/x',
      });
      asked.clear();
      out.removeWhere((m) => m['type'] != 'result');
      final result = await say('ping-$protocol');
      final ok =
          asked.length == 1 &&
          asked.single.path == path &&
          '${asked.single.auth}' == '$auth' &&
          result['is_error'] != true &&
          jsonEncode(out).contains('pong');
      if (!ok) {
        wrong.add(
          '$protocol: ${asked.map((a) => '${a.path} ${a.auth}')} '
          '${jsonEncode(out)}',
        );
      }
    }
    expect(wrong, isEmpty);
    // The conversation went along to the last endpoint.
    expect(asked.last.body, contains('ping-anthropic'));
  }, timeout: const Timeout(Duration(seconds: 100)));

  test('a Claude newer than pi\'s catalogue thinks adaptively', () async {
    await fill({
      'protocol': 'anthropic',
      'apiKey': 'k',
      'models': 'claude-opus-5-9',
    });
    await start('claude-opus-5-9');
    expect((await say('hi'))['is_error'], isNot(true));
    final body = jsonDecode(asked.single.body) as Map;
    expect((body['thinking'] as Map)['type'], 'adaptive');
    expect(asked.single.body, isNot(contains('budget_tokens')));
  });

  test('answers when installed as a copy', () async {
    final source = PluginSource.parse(env['PI_PLUGIN']!) as LocalPluginSource;
    final record = await manager.install(source.copyWith(link: false));
    expect(record.isLinked, false);
    await fill({'apiKey': 'k', 'models': 'm'});
    await start('m');
    expect((await say('hi'))['is_error'], isNot(true));
    expect(jsonEncode(out), contains('pong'));
  });

  test('goes on in a conversation after BaoCode was restarted', () async {
    await fill({'apiKey': 'k', 'models': 'm'});
    final file = p.join(temp.path, 'e2e.jsonl');
    await start('m', file: file);
    await say('REMEMBER-ME');
    transport!.close();
    await manager.reload('pi');
    await start('m', file: file);
    await say('next');
    expect(asked.last.body, contains('REMEMBER-ME'));
  });

  int times(String body, String part) => part.allMatches(body).length;

  Future<Map<String, Object?>> control(Map<String, Object?> request) async {
    final id = 'c${out.length}';
    transport!.write({
      'type': 'control_request',
      'request_id': id,
      'request': request,
    });
    Map<Object?, Object?>? answer;
    for (var i = 0; i < 1500 && answer == null; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
      answer = out
          .where((m) => m['type'] == 'control_response')
          .map((m) => m['response'] as Map)
          .where((r) => r['request_id'] == id)
          .firstOrNull;
    }
    return (answer!['response'] as Map).cast<String, Object?>();
  }

  test('a rewind takes the message back from pi too', () async {
    await fill({'apiKey': 'k', 'models': 'm'});
    await start('m', file: p.join(temp.path, 'e2e.jsonl'));
    await say('KEPT-FIRST', uuid: 'u1');
    await say('TAKEN-BACK', uuid: 'u2');
    final answer = await control({
      'subtype': 'rewind_conversation',
      'target_message_uuid': 'u2',
    });
    expect(answer['rewound'], true);
    await say('AFTER-IT', uuid: 'u3');
    expect(times(asked.last.body, 'KEPT-FIRST'), 1);
    expect(times(asked.last.body, 'TAKEN-BACK'), 0);
    expect(times(asked.last.body, 'AFTER-IT'), 1);
  });

  test('messages sent while a turn runs go into it', () async {
    await fill({'apiKey': 'k', 'models': 'm'});
    await start('m');
    hold = Completer<void>();
    transport!.write({
      'type': 'user',
      'uuid': 'u1',
      'message': {'role': 'user', 'content': 'START'},
    });
    while (asked.isEmpty) {
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    for (final (uuid, text, priority) in [
      ('u2', 'FOLLOW-UP', 'later'),
      ('u3', 'STEERING', 'next'),
      ('u4', 'CANCELLED', 'later'),
      ('u5', '/compact', 'later'),
    ]) {
      transport!.write({
        'type': 'user',
        'uuid': uuid,
        'priority': priority,
        'message': {'role': 'user', 'content': text},
      });
    }
    await Future<void>.delayed(const Duration(milliseconds: 500));
    final answer = await control({
      'subtype': 'cancel_async_message',
      'message_uuid': 'u4',
    });
    expect(answer['cancelled'], true);
    hold!.complete();
    // The command was left for a turn of its own.
    for (var i = 0; i < 1000; i++) {
      if (out.where((m) => m['type'] == 'result').length == 2) break;
      await Future<void>.delayed(const Duration(milliseconds: 10));
    }
    expect(asked.length, 3);
    expect(asked[1].body, contains('STEERING'));
    expect(asked[1].body, isNot(contains('FOLLOW-UP')));
    expect(times(asked[2].body, 'FOLLOW-UP'), 1);
    expect(asked.last.body, isNot(contains('CANCELLED')));
    final started = [
      for (final m in out)
        if (m['type'] == 'command_lifecycle' && m['state'] == 'started')
          m['command_uuid'],
    ];
    expect(started, ['u1', 'u3', 'u2', 'u5']);
    expect(out.where((m) => m['type'] == 'result').length, 2);
  });

  test(
    'a fork goes on from pi\'s own copy, whole or before a message',
    () async {
      await fill({'apiKey': 'k', 'models': 'm'});
      final file = p.join(temp.path, 'e2e.jsonl');
      for (final (into, before) in [('whole', null), ('part', 'u2')]) {
        final original = File(file);
        await start(
          'm',
          file: file,
          store: original.existsSync()
              ? await SessionStore.resumeAsync(
                  sessionId: 'e2e',
                  cwd: temp.path,
                  file: file,
                )
              : null,
        );
        if (before == null) {
          await say('FIRST-ONE', uuid: 'u1');
          await say('SECOND-ONE', uuid: 'u2');
        }
        // As the storage copies it: without the agent's sync notes.
        final lines = original
            .readAsLinesSync()
            .where((l) => !l.contains('kernel-session'))
            .toList();
        final cut = before == null
            ? lines.length
            : lines.indexWhere((l) => l.contains('"uuid":"$before"'));
        final path = p.join(temp.path, '$into.jsonl');
        File(path).writeAsStringSync('${lines.take(cut).join('\n')}\n');
        final answer = await control({
          'subtype': 'fork_session',
          'session_id': into,
          'path': path,
          'before': ?before,
          'title': 'Fork',
        });
        expect(answer['forked'], true, reason: into);
        transport!.close();
        await start(
          'm',
          store: await SessionStore.resumeAsync(
            sessionId: into,
            cwd: temp.path,
            file: path,
          ),
        );
        await say('IN-THE-FORK');
        final body = asked.last.body;
        expect(times(body, 'FIRST-ONE'), 1);
        expect(times(body, 'SECOND-ONE'), before == null ? 1 : 0);
        // pi's own messages, not a summary of them.
        expect(body, isNot(contains('began with another model')));
        transport!.close();
      }
    },
  );

  test('the context size picked in BaoCode is the one pi has', () async {
    await fill({'apiKey': 'k', 'models': 'm=64000'});
    await manager.refreshPluginModels('pi');
    expect(
      [for (final c in manager.cachedContextsOf('pi')['*']!) c.id],
      [
        'default',
        '200000',
        '256000',
        '300000',
        '400000',
        '500000',
        '800000',
        '1000000',
      ],
    );
    await start('m');
    Object? window() =>
        (out.lastWhere((m) => m['subtype'] == 'context_usage')['usage']
            as Map)['maxTokens'];
    await say('ONE');
    expect(window(), 64000);
    for (final (size, tokens) in [('800000', 800000), ('default', 64000)]) {
      await control({
        'subtype': 'apply_flag_settings',
        'settings': {'contextSize': size},
      });
      await say('AT-$size');
      expect(window(), tokens);
    }
  });

  test('an edit reaches the chat with the lines it added and removed', () async {
    await fill({'apiKey': 'k', 'models': 'm'});
    File(p.join(temp.path, 'a.txt')).writeAsStringSync('one\ntwo\n3\n');
    await start('m');
    await say('WRITE a.txt');
    final result =
        out.singleWhere((m) => m['tool_use_result'] != null)['tool_use_result']
            as Map;
    expect(p.basename('${result['filePath']}'), 'a.txt');
    // Told as it started: with pi's own input, not the lines of the diff.
    final calls = [
      for (final m in out)
        if (m['type'] == 'assistant')
          for (final b in (m['message'] as Map)['content'] as List)
            if ((b as Map)['type'] == 'tool_use') b['input'] as Map,
    ];
    expect(calls.single['content'], 'one\nTWO\n3\n4\n');
    expect(
      [
        for (final hunk in result['structuredPatch'] as List)
          for (final line in (hunk as Map)['lines'] as List)
            if (!'$line'.startsWith(' ')) line,
      ],
      ['-two', '+TWO', '+4'],
    );
  });
}
