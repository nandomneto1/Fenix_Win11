export const boards = {
    'esp32dev': 'Espressif ESP32 Dev Module',
    'esp32-s3-devkitc-1': 'Espressif ESP32-S3-DevKitC-1',
    'esp32-c3-devkitm-1': 'Espressif ESP32-C3-DevKitM-1',
    'rpipico': 'Raspberry Pi Pico (RP2040)',
    'rpipicow': 'Raspberry Pi Pico W (RP2040)',
    'rpipico2': 'Raspberry Pi Pico 2 (RP2350)',
    'rpipico2w': 'Raspberry Pi Pico 2 W (RP2350)',
    'uno': 'Arduino Uno R3',
}
export const languages = {
    'python py python3': 'main.py', 'javascript js node nodejs': 'main.js',
    'typescript ts': 'main.ts', 'jsx': 'App.jsx', 'tsx': 'App.tsx',
    'c': 'main.c', 'cpp c++ cxx cc': 'main.cpp', 'h': 'main.h', 'hpp': 'main.hpp',
    'arduino ino': 'src/main.ino', 'java': 'Main.java', 'rust rs': 'main.rs',
    'go golang': 'main.go', 'csharp cs c#': 'Program.cs', 'kotlin kt': 'Main.kt',
    'html html5': 'index.html', 'css': 'style.css', 'scss': 'style.scss',
    'ruby rb': 'main.rb', 'php': 'index.php', 'swift': 'main.swift', 'dart': 'main.dart',
    'lua': 'main.lua', 'sql': 'query.sql', 'r': 'main.R', 'scala': 'Main.scala',
    'bash sh shell zsh': 'script.sh', 'powershell ps1': 'script.ps1',
    'asm assembly': 'main.asm', 'verilog': 'main.v', 'vhdl': 'main.vhd',
    'json': 'data.json', 'yaml yml': 'config.yaml', 'toml': 'config.toml',
    'ini': 'config.ini', 'platformio': 'platformio.ini', 'xml': 'data.xml',
    'markdown md': 'README.md', 'dockerfile': 'Dockerfile', 'make makefile': 'Makefile',
    'cmake': 'CMakeLists.txt', 'diff patch': 'changes.patch', 'vue': 'App.vue',
    'svelte': 'App.svelte', 'cuda cu': 'main.cu', 'matlab': 'main.m',
}
export const starter = "~~~cpp filename=src/main.cpp\n#include <Arduino.h>\n\nvoid setup() {\n    Serial.begin(115200);\n}\n\nvoid loop() {\n    Serial.println(\"Fenix ready\");\n    delay(1000);\n}\n~~~\n~~~cpp filename=test/test_board/test_main.cpp\n#include <Arduino.h>\n#include <unity.h>\n\nvoid test_clock_advances() {\n    const unsigned long start = millis();\n    delay(25);\n    TEST_ASSERT_TRUE(millis() - start >= 20);\n}\n\nvoid setup() {\n    delay(2000);\n    UNITY_BEGIN();\n    RUN_TEST(test_clock_advances);\n    UNITY_END();\n}\n\nvoid loop() {}\n~~~"
