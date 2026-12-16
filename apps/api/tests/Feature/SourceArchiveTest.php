<?php

namespace Tests\Feature;

use App\Services\SourceManager;
use Tests\TestCase;

class SourceArchiveTest extends TestCase
{
    public function test_windows_backslash_zip_entries_are_extracted_into_folders(): void
    {
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-zip-'.bin2hex(random_bytes(4));
        $dest = $tmp.DIRECTORY_SEPARATOR.'out';
        mkdir($dest, 0775, true);
        $zipPath = $tmp.DIRECTORY_SEPARATOR.'windows.zip';

        // Archives created by Windows tools (e.g. PowerShell Compress-Archive) store
        // folder separators as backslashes inside the ZIP entry names.
        $zip = new \ZipArchive();
        $this->assertTrue($zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) === true);
        $zip->addFromString('index.html', '<h1>home</h1>');
        $zip->addFromString('blog\\index.html', '<h1>blog</h1>');
        $zip->addFromString('assets\\css\\site.css', 'body{}');
        $zip->close();

        app(SourceManager::class)->extractZip($zipPath, $dest);

        $this->assertSame('<h1>home</h1>', file_get_contents($dest.DIRECTORY_SEPARATOR.'index.html'));
        $this->assertSame('<h1>blog</h1>', file_get_contents($dest.DIRECTORY_SEPARATOR.'blog'.DIRECTORY_SEPARATOR.'index.html'));
        $this->assertSame('body{}', file_get_contents($dest.DIRECTORY_SEPARATOR.'assets'.DIRECTORY_SEPARATOR.'css'.DIRECTORY_SEPARATOR.'site.css'));

        @unlink($zipPath);
        @unlink($dest.DIRECTORY_SEPARATOR.'index.html');
        @unlink($dest.DIRECTORY_SEPARATOR.'blog'.DIRECTORY_SEPARATOR.'index.html');
        @rmdir($dest.DIRECTORY_SEPARATOR.'blog');
        @unlink($dest.DIRECTORY_SEPARATOR.'assets'.DIRECTORY_SEPARATOR.'css'.DIRECTORY_SEPARATOR.'site.css');
        @rmdir($dest.DIRECTORY_SEPARATOR.'assets'.DIRECTORY_SEPARATOR.'css');
        @rmdir($dest.DIRECTORY_SEPARATOR.'assets');
        @rmdir($dest);
        @rmdir($tmp);
    }

    public function test_single_top_level_folder_is_unwrapped(): void
    {
        $tmp = sys_get_temp_dir().DIRECTORY_SEPARATOR.'cp-zip-'.bin2hex(random_bytes(4));
        $dest = $tmp.DIRECTORY_SEPARATOR.'out';
        mkdir($dest, 0775, true);
        $zipPath = $tmp.DIRECTORY_SEPARATOR.'wrapped.zip';
        $zip = new \ZipArchive();
        $this->assertTrue($zip->open($zipPath, \ZipArchive::CREATE | \ZipArchive::OVERWRITE) === true);
        $zip->addFromString('my-site\\index.html', '<h1>wrapped</h1>');
        $zip->close();

        app(SourceManager::class)->extractZip($zipPath, $dest);

        $this->assertFileExists($dest.DIRECTORY_SEPARATOR.'index.html');
        $this->assertDirectoryDoesNotExist($dest.DIRECTORY_SEPARATOR.'my-site');

        @unlink($zipPath);
        @unlink($dest.DIRECTORY_SEPARATOR.'index.html');
        @rmdir($dest);
        @rmdir($tmp);
    }
}
