#![cfg(feature = "encoder")]

use gerry_audio_dsp::{encode_ima_adpcm_block_64, IMA_ADPCM_BLOCK_BYTES, IMA_ADPCM_BLOCK_FRAMES};

fn sine_block() -> [i16; IMA_ADPCM_BLOCK_FRAMES] {
    let mut pcm = [0i16; IMA_ADPCM_BLOCK_FRAMES];
    for (i, s) in pcm.iter_mut().enumerate() {
        let v = (core::f32::consts::TAU * 750.0 * (i as f32 / 48_000.0)).sin() * 18_000.0;
        *s = v.round() as i16;
    }
    pcm
}

fn impulse_and_ramp_block() -> [i16; IMA_ADPCM_BLOCK_FRAMES] {
    let mut pcm = [0i16; IMA_ADPCM_BLOCK_FRAMES];
    for (i, s) in pcm.iter_mut().enumerate() {
        *s = match i {
            0 => -12_345,
            1 => 24_000,
            2 => -28_000,
            3..=31 => (-20_000 + ((i as i32 - 3) * 1_400)).clamp(-32_768, 32_767) as i16,
            _ => (15_000 - ((i as i32 - 32) * 900)).clamp(-32_768, 32_767) as i16,
        };
    }
    pcm
}

fn build_json() -> String {
    let cases = [
        ("sine_750hz", sine_block()),
        ("impulse_and_ramp", impulse_and_ramp_block()),
    ];
    let mut out = String::from("{\n  \"cases\": [\n");
    for (ci, (name, pcm)) in cases.iter().enumerate() {
        let mut blk = [0u8; IMA_ADPCM_BLOCK_BYTES];
        encode_ima_adpcm_block_64(pcm, &mut blk);
        let pcm_str: Vec<String> = pcm.iter().map(|v| v.to_string()).collect();
        let blk_str: Vec<String> = blk.iter().map(|b| b.to_string()).collect();
        out.push_str("    {\n");
        out.push_str(&format!("      \"name\": \"{name}\",\n"));
        out.push_str(&format!("      \"pcm\": [{}],\n", pcm_str.join(", ")));
        out.push_str(&format!("      \"block36\": [{}]\n", blk_str.join(", ")));
        out.push_str("    }");
        if ci + 1 < cases.len() {
            out.push(',');
        }
        out.push('\n');
    }
    out.push_str("  ]\n}\n");
    out
}

#[test]
fn adpcm_block64_conformance_matches_fixture() {
    let generated = build_json();
    let fixture_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures")
        .join("adpcm-vectors.json");

    if std::env::var("UPDATE_ADPCM_VECTORS").as_deref() == Ok("1") {
        if let Some(parent) = fixture_path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&fixture_path, &generated).unwrap();
    }

    let existing = std::fs::read_to_string(&fixture_path)
        .unwrap_or_else(|e| panic!("Missing {}: {e}", fixture_path.display()));
    assert_eq!(
        existing.replace("\r\n", "\n"),
        generated.replace("\r\n", "\n")
    );
}
