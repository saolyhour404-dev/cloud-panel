<?php

namespace Tests\Feature;

use App\Models\Node;
use App\Services\Agent\AgentClient;
use App\Services\Agent\AgentException;
use Illuminate\Support\Facades\Http;
use Tests\TestCase;

class AgentStreamingTest extends TestCase
{
    private function node(): Node
    {
        return new Node([
            'name' => 'stream-node',
            'agent_url' => 'http://127.0.0.1:9090',
            'agent_token' => str_repeat('s', 48),
        ]);
    }

    private function tarFile(): string
    {
        $path = tempnam(sys_get_temp_dir(), 'cptar');
        file_put_contents($path, 'fake-tar-context');

        return $path;
    }

    public function test_streaming_build_parses_live_log_events_and_final_result(): void
    {
        $body = json_encode(['type' => 'log', 'line' => "Step 1/4 : FROM node:24-alpine\n"])."\n"
            .json_encode(['type' => 'log', 'line' => " ---> cached\n"])."\n"
            .json_encode(['type' => 'result', 'data' => ['imageId' => 'sha256:abc123', 'tag' => 'cp/app:1', 'logs' => 'done']])."\n";
        Http::fake(['*/v1/builds*' => Http::response($body, 200, ['Content-Type' => 'application/x-ndjson; charset=utf-8'])]);
        $tar = $this->tarFile();
        $events = [];
        try {
            $result = AgentClient::for($this->node())->buildImageStreaming(
                $tar,
                'cp/app:1',
                null,
                [],
                [],
                false,
                60,
                function (array $event) use (&$events): void {
                    $events[] = $event;
                },
            );
        } finally {
            @unlink($tar);
        }

        $this->assertSame('sha256:abc123', $result['imageId']);
        $this->assertCount(2, $events);
        $this->assertSame("Step 1/4 : FROM node:24-alpine\n", $events[0]['line']);
        $this->assertStringContainsString('stream=1', Http::recorded()[0][0]->url());
    }

    public function test_streaming_build_turns_error_event_into_agent_exception_with_logs(): void
    {
        $body = json_encode(['type' => 'log', 'line' => "npm ERR! missing script: build\n"])."\n"
            .json_encode(['type' => 'error', 'message' => 'The command returned a non-zero code: 1', 'logs' => "npm ERR! missing script: build\n"])."\n";
        Http::fake(['*/v1/builds*' => Http::response($body, 200, ['Content-Type' => 'application/x-ndjson'])]);
        $tar = $this->tarFile();
        try {
            AgentClient::for($this->node())->buildImageStreaming($tar, 'cp/app:2', null, [], [], false, 60);
            $this->fail('Expected AgentException');
        } catch (AgentException $e) {
            $this->assertStringContainsString('non-zero code', $e->getMessage());
            $this->assertStringContainsString('missing script', $e->logs);
        } finally {
            @unlink($tar);
        }
    }

    public function test_streaming_build_falls_back_to_plain_json_from_older_agents(): void
    {
        Http::fake(['*/v1/builds*' => Http::response(['data' => ['imageId' => 'sha256:legacy', 'tag' => 'cp/app:3', 'logs' => 'legacy logs']], 200, ['Content-Type' => 'application/json'])]);
        $tar = $this->tarFile();
        try {
            $result = AgentClient::for($this->node())->buildImageStreaming($tar, 'cp/app:3', null, [], [], false, 60);
        } finally {
            @unlink($tar);
        }

        $this->assertSame('sha256:legacy', $result['imageId']);
        $this->assertSame('legacy logs', $result['logs']);
    }
}
