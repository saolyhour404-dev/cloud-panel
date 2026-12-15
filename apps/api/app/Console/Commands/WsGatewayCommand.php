<?php

namespace App\Console\Commands;

use App\Models\User;
use App\Services\ActivityLogger;
use App\Services\Agent\AgentClient;
use App\Services\TerminalService;
use Illuminate\Console\Command;
use Ratchet\Client\WebSocket as ClientWebSocket;
use Ratchet\ConnectionInterface;
use Ratchet\Http\HttpServer;
use Ratchet\MessageComponentInterface;
use Ratchet\Server\IoServer;
use Ratchet\WebSocket\WsServer;
use React\EventLoop\Loop;
use SplObjectStorage;
use Throwable;

class WsGatewayCommand extends Command
{
    protected $signature = 'panel:ws-gateway {--host=0.0.0.0} {--port=}';

    protected $description = 'Run the authenticated WebSocket gateway for web terminals and game consoles';

    public function handle(TerminalService $terminals): int
    {
        $host = (string) $this->option('host');
        $port = (int) ($this->option('port') ?: config('panel.ws_gateway_port', 8081));
        $gateway = new TerminalGateway($terminals);
        $this->info("Terminal gateway listening on ws://{$host}:{$port}");
        IoServer::factory(new HttpServer(new WsServer($gateway)), $port, $host)->run();

        return self::SUCCESS;
    }
}

class TerminalGateway implements MessageComponentInterface
{
    private SplObjectStorage $connections;

    public function __construct(private readonly TerminalService $terminals)
    {
        $this->connections = new SplObjectStorage();
    }

    public function onOpen(ConnectionInterface $conn): void
    {
        try {
            $request = $conn->httpRequest;
            parse_str($request->getUri()->getQuery(), $query);
            $ticket = is_string($query['ticket'] ?? null) ? $query['ticket'] : '';
            if ($ticket === '') {
                $this->reject($conn, 'unauthorized', 'A terminal ticket is required.');
                return;
            }
            $session = $this->terminals->consume($ticket);
            if (! $session) {
                $this->reject($conn, 'invalid_ticket', 'This terminal ticket is invalid, expired or already used. Open the terminal again.');
                return;
            }
            $node = $session->node;
            if (! $node) {
                $this->terminals->end($session, 'node_missing');
                $this->reject($conn, 'node_missing', 'The node for this session no longer exists.');
                return;
            }

            $state = [
                'session' => $session,
                'upstream' => null,
                'buffer' => [],
                'closed' => false,
                'idle_timer' => null,
                'max_timer' => null,
            ];
            $this->connections[$conn] = $state;

            $user = $session->user_id ? User::find($session->user_id) : null;
            $label = $session->metadata['label'] ?? $session->container_name;
            ActivityLogger::log('terminal.started', "Terminal session opened on {$label}", $session->project ?? $session->gameServer, [
                'session_id' => $session->id, 'container' => $session->container_name, 'mode' => $session->mode,
            ], $user);

            $idle = max(60, (int) config('panel.terminal_idle_timeout', 900));
            $max = max($idle, (int) config('panel.terminal_max_duration', 14400));
            $this->resetIdle($conn, $idle);
            $state = $this->connections[$conn];
            $state['max_timer'] = Loop::addTimer($max, fn () => $this->closeBrowser($conn, 'max_duration'));
            $this->connections[$conn] = $state;

            $agent = AgentClient::for($node);
            $wsPath = '/v1/containers/'.rawurlencode($session->container_name).'/terminal?mode='.($session->mode === 'console' ? 'console' : 'shell');
            $signed = $agent->webSocketPathWithQuery($wsPath);
            $base = preg_replace('#^http#i', 'ws', $agent->baseUrl());
            $url = $base.$signed['path'];
            $headers = [
                'X-Agent-Timestamp' => $signed['timestamp'],
                'X-Agent-Signature' => $signed['signature'],
            ];

            \Ratchet\Client\connect($url, [], $headers)->then(
                function (ClientWebSocket $upstream) use ($conn) {
                    if (! $this->connections->contains($conn)) {
                        $upstream->close();
                        return;
                    }
                    $state = $this->connections[$conn];
                    if ($state['closed']) {
                        $upstream->close();
                        return;
                    }
                    $state['upstream'] = $upstream;
                    $buffer = $state['buffer'];
                    $state['buffer'] = [];
                    $this->connections[$conn] = $state;

                    $upstream->on('message', function ($message) use ($conn) {
                        if (! $this->connections->contains($conn)) {
                            return;
                        }
                        $this->resetIdle($conn, max(60, (int) config('panel.terminal_idle_timeout', 900)));
                        $conn->send((string) $message);
                    });
                    $upstream->on('close', function ($code = null, $reason = null) use ($conn) {
                        $this->closeBrowser($conn, 'agent_closed');
                    });
                    $upstream->on('error', function (Throwable $e) use ($conn) {
                        $this->sendJson($conn, ['type' => 'error', 'code' => 'agent_error', 'message' => 'Terminal agent error: '.$e->getMessage()]);
                        $this->closeBrowser($conn, 'agent_error');
                    });

                    foreach ($buffer as $pending) {
                        $upstream->send($pending);
                    }
                },
                function (Throwable $e) use ($conn) {
                    $this->sendJson($conn, ['type' => 'error', 'code' => 'agent_unreachable', 'message' => 'Unable to reach the node agent terminal endpoint: '.$e->getMessage()]);
                    $this->closeBrowser($conn, 'agent_unreachable');
                },
            );
        } catch (Throwable $e) {
            report($e);
            $this->reject($conn, 'gateway_error', 'Unable to open terminal session.');
        }
    }

    public function onMessage(ConnectionInterface $from, $msg): void
    {
        if (! $this->connections->contains($from)) {
            return;
        }
        $raw = (string) $msg;
        if (strlen($raw) > 131072) {
            $this->sendJson($from, ['type' => 'error', 'code' => 'message_too_large', 'message' => 'Message exceeds the terminal size limit.']);
            $this->closeBrowser($from, 'message_too_large');

            return;
        }
        $decoded = json_decode($raw, true);
        if (! is_array($decoded) || ! isset($decoded['type']) || ! in_array($decoded['type'], ['input', 'resize', 'ping'], true)) {
            $this->sendJson($from, ['type' => 'error', 'code' => 'invalid_message', 'message' => 'Terminal messages must be JSON control frames.']);

            return;
        }
        if ($decoded['type'] === 'ping') {
            $this->sendJson($from, ['type' => 'pong']);

            return;
        }
        $this->resetIdle($from, max(60, (int) config('panel.terminal_idle_timeout', 900)));
        $state = $this->connections[$from];
        if ($state['closed']) {
            return;
        }
        if ($state['upstream'] instanceof ClientWebSocket) {
            $state['upstream']->send($raw);
        } elseif (count($state['buffer']) < 32) {
            $state['buffer'][] = $raw;
            $this->connections[$from] = $state;
        }
    }

    public function onClose(ConnectionInterface $conn): void
    {
        $this->closeBrowser($conn, 'client_closed', false);
    }

    public function onError(ConnectionInterface $conn, \Exception $e): void
    {
        $this->sendJson($conn, ['type' => 'error', 'code' => 'connection_error', 'message' => $e->getMessage()]);
        $this->closeBrowser($conn, 'connection_error');
    }

    private function resetIdle(ConnectionInterface $conn, int $seconds): void
    {
        if (! $this->connections->contains($conn)) {
            return;
        }
        $state = $this->connections[$conn];
        if ($state['closed']) {
            return;
        }
        if ($state['idle_timer']) {
            Loop::cancelTimer($state['idle_timer']);
        }
        $state['idle_timer'] = Loop::addTimer($seconds, function () use ($conn) {
            $this->sendJson($conn, ['type' => 'error', 'code' => 'session_timeout', 'message' => 'Session closed after inactivity.']);
            $this->closeBrowser($conn, 'idle_timeout');
        });
        $this->connections[$conn] = $state;
    }

    private function closeBrowser(ConnectionInterface $conn, string $reason, bool $closeSocket = true): void
    {
        if (! $this->connections->contains($conn)) {
            return;
        }
        $state = $this->connections[$conn];
        if ($state['closed']) {
            return;
        }
        $state['closed'] = true;
        $this->connections[$conn] = $state;
        if ($state['idle_timer']) {
            Loop::cancelTimer($state['idle_timer']);
        }
        if ($state['max_timer']) {
            Loop::cancelTimer($state['max_timer']);
        }
        if ($state['upstream'] instanceof ClientWebSocket) {
            try {
                $state['upstream']->close();
            } catch (Throwable) {
                // ignore
            }
        }
        try {
            $this->terminals->end($state['session'], $reason);
        } catch (Throwable $e) {
            report($e);
        }
        $this->connections->detach($conn);
        if ($closeSocket) {
            try {
                $conn->close();
            } catch (Throwable) {
                // ignore
            }
        }
    }

    private function reject(ConnectionInterface $conn, string $code, string $message): void
    {
        $this->sendJson($conn, ['type' => 'error', 'code' => $code, 'message' => $message]);
        $conn->close();
    }

    private function sendJson(ConnectionInterface $conn, array $payload): void
    {
        try {
            $conn->send(json_encode($payload, JSON_UNESCAPED_SLASHES));
        } catch (Throwable) {
            // ignore closed sockets
        }
    }
}
