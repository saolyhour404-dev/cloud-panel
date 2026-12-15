<?php

namespace Database\Seeders;

use App\Models\GameTemplate;
use Illuminate\Database\Seeder;

class GameTemplateSeeder extends Seeder
{
    public function run(): void
    {
        $javaVersions = ['LATEST', '26.4', '1.21.4', '1.21.1', '1.20.6', '1.20.4', '1.20.1', '1.19.4', '1.18.2', '1.16.5', '1.12.2'];

        $javaVariables = [
            ['key' => 'EULA', 'label' => 'Accept Mojang EULA', 'description' => 'Must be TRUE to run a Minecraft server.', 'default' => 'TRUE', 'type' => 'boolean', 'required' => true],
            ['key' => 'VERSION', 'label' => 'Minecraft version', 'description' => 'Any version supported by the image: LATEST, 26.4, 1.21.4, 1.20.1, 1.16.5, 1.12.2, a snapshot, or a Paper/Forge build. Type any value.', 'default' => 'LATEST', 'type' => 'text', 'options' => $javaVersions],
            ['key' => 'MEMORY', 'label' => 'Java heap', 'description' => 'Example: 2G. Keep below the container RAM limit.', 'default' => '2G'],
            ['key' => 'DIFFICULTY', 'label' => 'Difficulty', 'default' => 'normal', 'type' => 'select', 'options' => ['peaceful', 'easy', 'normal', 'hard']],
            ['key' => 'MAX_PLAYERS', 'label' => 'Max players', 'default' => '20', 'type' => 'number'],
            ['key' => 'ONLINE_MODE', 'label' => 'Online mode', 'default' => 'TRUE', 'type' => 'boolean'],
            ['key' => 'ENABLE_RCON', 'label' => 'Enable RCON', 'default' => 'TRUE', 'type' => 'boolean'],
            ['key' => 'RCON_PASSWORD', 'label' => 'RCON password', 'default' => '', 'secret' => true],
            ['key' => 'MOTD', 'label' => 'Message of the day', 'default' => 'A Cloud Panel server'],
        ];

        $java = function (string $slug, string $name, string $type, string $description) use ($javaVersions, $javaVariables) {
            return [
                'slug' => $slug,
                'name' => $name,
                'game' => 'minecraft-java',
                'description' => $description,
                'icon' => 'Blocks',
                'docker_images' => [
                    'java25' => 'itzg/minecraft-server:java25',
                    'java21' => 'itzg/minecraft-server:java21',
                    'java17' => 'itzg/minecraft-server:java17',
                ],
                'default_image' => 'itzg/minecraft-server:java25',
                'default_port' => 25565,
                'additional_ports' => [['port' => 25575, 'protocol' => 'tcp', 'purpose' => 'RCON']],
                'protocol' => 'tcp',
                'startup_command' => null,
                'stop_command' => 'stop',
                'working_dir' => '/data',
                'variables' => array_merge([['key' => 'TYPE', 'label' => 'Server type', 'default' => $type, 'type' => 'select', 'options' => ['VANILLA', 'PAPER', 'PURPUR', 'FABRIC', 'FORGE', 'NEOFORGE', 'VELOCITY', 'WATERFALL']]], $javaVariables),
                'supports_players' => true,
                'supports_rcon' => true,
                'default_version' => 'LATEST',
                'version_options' => $javaVersions,
            ];
        };

        $templates = [
            $java('minecraft-java', 'Minecraft Java', 'VANILLA', 'Official Minecraft Java server, provisioned automatically by itzg/minecraft-server.'),
            $java('minecraft-paper', 'Minecraft Paper', 'PAPER', 'High-performance Paper server with plugin support.'),
            $java('minecraft-purpur', 'Minecraft Purpur', 'PURPUR', 'Purpur server with extended configuration options.'),
            $java('minecraft-fabric', 'Minecraft Fabric', 'FABRIC', 'Fabric modded server. Add mods to the mods folder in the file manager.'),
            $java('minecraft-forge', 'Minecraft Forge', 'FORGE', 'Forge modded server. Set the Forge version through VERSION if needed.'),
            $java('minecraft-neoforge', 'Minecraft NeoForge', 'NEOFORGE', 'NeoForge modded server for modern Minecraft versions.'),
            $java('minecraft-velocity', 'Minecraft Velocity', 'VELOCITY', 'Velocity proxy. Set ONLINE_MODE=FALSE when running behind a private network.'),
            $java('minecraft-waterfall', 'Minecraft Waterfall', 'WATERFALL', 'Waterfall proxy for BungeeCord-compatible networks.'),
            [
                'slug' => 'minecraft-bedrock', 'name' => 'Minecraft Bedrock', 'game' => 'minecraft-bedrock',
                'description' => 'Official Minecraft Bedrock Dedicated Server via itzg/minecraft-bedrock-server.',
                'icon' => 'Box', 'docker_images' => ['latest' => 'itzg/minecraft-bedrock-server:latest'], 'default_image' => 'itzg/minecraft-bedrock-server:latest',
                'default_port' => 19132, 'additional_ports' => [], 'protocol' => 'udp',
                'startup_command' => null, 'stop_command' => 'stop', 'working_dir' => '/data',
                'variables' => [
                    ['key' => 'EULA', 'label' => 'Accept Mojang EULA', 'default' => 'TRUE', 'type' => 'boolean', 'required' => true],
                    ['key' => 'VERSION', 'label' => 'Version', 'description' => 'Any Bedrock Dedicated Server version: LATEST or a specific version such as 1.21.60. Type any value.', 'default' => 'LATEST', 'type' => 'text', 'options' => ['LATEST', '1.21.60', '1.21.50', '1.21.40', '1.21.2']],
                    ['key' => 'SERVER_NAME', 'label' => 'Server name', 'default' => 'Cloud Panel Bedrock'],
                    ['key' => 'GAMEMODE', 'label' => 'Game mode', 'default' => 'survival', 'type' => 'select', 'options' => ['survival', 'creative', 'adventure']],
                    ['key' => 'DIFFICULTY', 'label' => 'Difficulty', 'default' => 'normal', 'type' => 'select', 'options' => ['peaceful', 'easy', 'normal', 'hard']],
                    ['key' => 'MAX_PLAYERS', 'label' => 'Max players', 'default' => '10', 'type' => 'number'],
                ],
                'supports_players' => true, 'supports_rcon' => false, 'default_version' => 'LATEST',
                'version_options' => ['LATEST', '1.21.60', '1.21.50', '1.21.40', '1.21.2'],
            ],
            [
                'slug' => 'samp', 'name' => 'SA-MP', 'game' => 'samp',
                'description' => 'San Andreas Multiplayer runtime. Upload your gamemode and server.cfg through the file manager.',
                'icon' => 'Gamepad2', 'docker_images' => ['default' => 'ghcr.io/pterodactyl/games:samp'], 'default_image' => 'ghcr.io/pterodactyl/games:samp',
                'default_port' => 7777, 'additional_ports' => [['port' => 7778, 'protocol' => 'udp', 'purpose' => 'Query']], 'protocol' => 'udp',
                'startup_command' => './samp03svr', 'stop_command' => null, 'working_dir' => '/home/container',
                'variables' => [
                    ['key' => 'SERVER_PORT', 'label' => 'Server port', 'default' => '7777', 'type' => 'number'],
                    ['key' => 'RCON_PASSWORD', 'label' => 'RCON password', 'default' => '', 'secret' => true],
                ],
                'supports_players' => false, 'supports_rcon' => true, 'default_version' => '0.3.7-R5',
                'version_options' => ['0.3.7-R5', '0.3.DL'],
            ],
            [
                'slug' => 'fivem', 'name' => 'FiveM', 'game' => 'fivem',
                'description' => 'FiveM FXServer runtime. A server data directory and a Cfx.re license key are required for first boot.',
                'icon' => 'Car', 'docker_images' => ['latest' => 'spritsail/fivem:latest'], 'default_image' => 'spritsail/fivem:latest',
                'default_port' => 30120, 'additional_ports' => [['port' => 30110, 'protocol' => 'tcp', 'purpose' => 'txAdmin']], 'protocol' => 'both',
                'startup_command' => null, 'stop_command' => null, 'working_dir' => '/home/container',
                'variables' => [
                    ['key' => 'FS_KEY', 'label' => 'Cfx.re license key', 'description' => 'Server key from keymaster.cfx.re (also accepted as FIVEM_LICENSE_KEY).', 'default' => '', 'secret' => true, 'required' => true],
                    ['key' => 'RCON_PASSWORD', 'label' => 'RCON password', 'default' => '', 'secret' => true],
                    ['key' => 'ONESYNC_ENABLED', 'label' => 'OneSync enabled', 'default' => 'true', 'type' => 'boolean'],
                ],
                'supports_players' => true, 'supports_rcon' => true, 'default_version' => 'latest',
                'version_options' => ['latest', 'recommended'],
            ],
            [
                'slug' => 'terraria', 'name' => 'Terraria', 'game' => 'terraria',
                'description' => 'Terraria dedicated server via ryshe/terraria. Configure world settings with environment variables.',
                'icon' => 'Trees', 'docker_images' => ['latest' => 'ryshe/terraria:latest'], 'default_image' => 'ryshe/terraria:latest',
                'default_port' => 7777, 'additional_ports' => [], 'protocol' => 'tcp',
                'startup_command' => null, 'stop_command' => null, 'working_dir' => '/root/.local/share/Terraria/Worlds',
                'variables' => [
                    ['key' => 'WORLD_NAME', 'label' => 'World name', 'default' => 'world'],
                    ['key' => 'WORLD_SIZE', 'label' => 'World size', 'default' => '2', 'type' => 'select', 'options' => ['1', '2', '3']],
                    ['key' => 'DIFFICULTY', 'label' => 'Difficulty', 'default' => '0', 'type' => 'select', 'options' => ['0', '1', '2', '3']],
                    ['key' => 'MAX_PLAYERS', 'label' => 'Max players', 'default' => '8', 'type' => 'number'],
                    ['key' => 'PASSWORD', 'label' => 'Server password', 'default' => '', 'secret' => true],
                ],
                'supports_players' => true, 'supports_rcon' => false, 'default_version' => 'latest',
                'version_options' => ['latest', '1.4.4.9'],
            ],
            [
                'slug' => 'custom', 'name' => 'Custom game server', 'game' => 'custom',
                'description' => 'Any dedicated game server image. Provide an image, startup command, port and environment variables.',
                'icon' => 'Puzzle', 'docker_images' => [], 'default_image' => 'alpine:3.20',
                'default_port' => 7777, 'additional_ports' => [], 'protocol' => 'both',
                'startup_command' => null, 'stop_command' => null, 'working_dir' => '/data',
                'variables' => [
                    ['key' => 'SERVER_PORT', 'label' => 'Server port', 'default' => '7777', 'type' => 'number'],
                ],
                'supports_players' => false, 'supports_rcon' => false, 'default_version' => null,
                'version_options' => [],
            ],
        ];

        foreach ($templates as $template) {
            GameTemplate::firstOrCreate(['slug' => $template['slug']], array_merge($template, ['is_builtin' => true]));
        }
    }
}
