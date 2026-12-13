/// 영문 두벌식 자판 입력을 완성된 한글 음절 문자열로 변환한다.
/// 영문자와 공백만으로 이루어지고 모든 글자가 완성된 한글 음절(`가`..=`힣`)이 될 때만 `Some`을 돌려준다.

#[derive(Clone, Copy)]
struct Cons {
    cho: u32,
    jong: Option<u32>,
}

enum Jamo {
    Cons(Cons),
    Vowel(u32),
}

fn map_key(ch: char) -> Option<Jamo> {
    match ch {
        'r' => Some(Jamo::Cons(Cons { cho: 0, jong: Some(1) })),   // ㄱ
        'R' => Some(Jamo::Cons(Cons { cho: 1, jong: Some(2) })),   // ㄲ
        's' | 'S' => Some(Jamo::Cons(Cons { cho: 2, jong: Some(4) })), // ㄴ
        'e' => Some(Jamo::Cons(Cons { cho: 3, jong: Some(7) })),   // ㄷ
        'E' => Some(Jamo::Cons(Cons { cho: 4, jong: None })),      // ㄸ
        'f' | 'F' => Some(Jamo::Cons(Cons { cho: 5, jong: Some(8) })), // ㄹ
        'a' | 'A' => Some(Jamo::Cons(Cons { cho: 6, jong: Some(16) })), // ㅁ
        'q' => Some(Jamo::Cons(Cons { cho: 7, jong: Some(17) })),  // ㅂ
        'Q' => Some(Jamo::Cons(Cons { cho: 8, jong: None })),      // ㅃ
        't' => Some(Jamo::Cons(Cons { cho: 9, jong: Some(19) })),  // ㅅ
        'T' => Some(Jamo::Cons(Cons { cho: 10, jong: Some(20) })), // ㅆ
        'd' | 'D' => Some(Jamo::Cons(Cons { cho: 11, jong: Some(21) })), // ㅇ
        'w' => Some(Jamo::Cons(Cons { cho: 12, jong: Some(22) })), // ㅈ
        'W' => Some(Jamo::Cons(Cons { cho: 13, jong: None })),     // ㅉ
        'c' | 'C' => Some(Jamo::Cons(Cons { cho: 14, jong: Some(23) })), // ㅊ
        'z' | 'Z' => Some(Jamo::Cons(Cons { cho: 15, jong: Some(24) })), // ㅋ
        'x' | 'X' => Some(Jamo::Cons(Cons { cho: 16, jong: Some(25) })), // ㅌ
        'v' | 'V' => Some(Jamo::Cons(Cons { cho: 17, jong: Some(26) })), // ㅍ
        'g' | 'G' => Some(Jamo::Cons(Cons { cho: 18, jong: Some(27) })), // ㅎ
        'k' | 'K' => Some(Jamo::Vowel(0)),  // ㅏ
        'o' => Some(Jamo::Vowel(1)),        // ㅐ
        'O' => Some(Jamo::Vowel(3)),        // ㅒ
        'i' | 'I' => Some(Jamo::Vowel(2)),  // ㅑ
        'j' | 'J' => Some(Jamo::Vowel(4)),  // ㅓ
        'p' => Some(Jamo::Vowel(5)),        // ㅔ
        'P' => Some(Jamo::Vowel(7)),        // ㅖ
        'u' | 'U' => Some(Jamo::Vowel(6)),  // ㅕ
        'h' | 'H' => Some(Jamo::Vowel(8)),  // ㅗ
        'y' | 'Y' => Some(Jamo::Vowel(12)), // ㅛ
        'n' | 'N' => Some(Jamo::Vowel(13)), // ㅜ
        'b' | 'B' => Some(Jamo::Vowel(17)), // ㅠ
        'm' | 'M' => Some(Jamo::Vowel(18)), // ㅡ
        'l' | 'L' => Some(Jamo::Vowel(20)), // ㅣ
        _ => None,
    }
}

fn combine_vowel(v1: u32, v2: u32) -> Option<u32> {
    match (v1, v2) {
        (8, 0) => Some(9),   // ㅗ + ㅏ = ㅘ
        (8, 1) => Some(10),  // ㅗ + ㅐ = ㅙ
        (8, 20) => Some(11), // ㅗ + ㅣ = ㅚ
        (13, 4) => Some(14), // ㅜ + ㅓ = ㅝ
        (13, 5) => Some(15), // ㅜ + ㅔ = ㅞ
        (13, 20) => Some(16), // ㅜ + ㅣ = ㅟ
        (18, 20) => Some(19), // ㅡ + ㅣ = ㅢ
        _ => None,
    }
}

fn combine_jong(c1: u32, c2: u32) -> Option<u32> {
    match (c1, c2) {
        (0, 9) => Some(3),   // ㄱ + ㅅ = ㄳ
        (2, 12) => Some(5),  // ㄴ + ㅈ = ㄵ
        (2, 18) => Some(6),  // ㄴ + ㅎ = ㄶ
        (5, 0) => Some(9),   // ㄹ + ㄱ = ㄺ
        (5, 6) => Some(10),  // ㄹ + ㅁ = ㄻ
        (5, 7) => Some(11),  // ㄹ + ㅂ = ㄼ
        (5, 9) => Some(12),  // ㄹ + ㅅ = ㄽ
        (5, 16) => Some(13), // ㄹ + ㅌ = ㄾ
        (5, 17) => Some(14), // ㄹ + ㅍ = ㄿ
        (5, 18) => Some(15), // ㄹ + ㅎ = ㅀ
        (7, 9) => Some(18),  // ㅂ + ㅅ = ㅄ
        _ => None,
    }
}

fn compose_syllable(cho: u32, jung: u32, jong: u32) -> char {
    let code = 0xAC00 + (cho * 21 + jung) * 28 + jong;
    char::from_u32(code).unwrap_or('\u{AC00}')
}

enum State {
    Empty,
    Cho(u32),
    ChoJung(u32, u32),
    ChoJungJong {
        cho: u32,
        jung: u32,
        first: Cons,
        second_cho: Option<u32>,
        jong_code: u32,
    },
}

fn convert_word(word: &str) -> Option<String> {
    if word.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(word.len());
    let mut state = State::Empty;

    for ch in word.chars() {
        let jamo = map_key(ch)?;
        match state {
            State::Empty => match jamo {
                Jamo::Cons(c) => state = State::Cho(c.cho),
                Jamo::Vowel(_) => return None,
            },
            State::Cho(cho) => match jamo {
                Jamo::Cons(_) => return None,
                Jamo::Vowel(v) => state = State::ChoJung(cho, v),
            },
            State::ChoJung(cho, jung) => match jamo {
                Jamo::Vowel(v2) => {
                    let combined = combine_vowel(jung, v2)?;
                    state = State::ChoJung(cho, combined);
                }
                Jamo::Cons(c) => {
                    if let Some(jong_code) = c.jong {
                        state = State::ChoJungJong {
                            cho,
                            jung,
                            first: c,
                            second_cho: None,
                            jong_code,
                        };
                    } else {
                        out.push(compose_syllable(cho, jung, 0));
                        state = State::Cho(c.cho);
                    }
                }
            },
            State::ChoJungJong {
                cho,
                jung,
                first,
                second_cho,
                jong_code,
            } => match jamo {
                Jamo::Vowel(v) => {
                    if let Some(sec) = second_cho {
                        let first_jong = first.jong?;
                        out.push(compose_syllable(cho, jung, first_jong));
                        state = State::ChoJung(sec, v);
                    } else {
                        out.push(compose_syllable(cho, jung, 0));
                        state = State::ChoJung(first.cho, v);
                    }
                }
                Jamo::Cons(c) => {
                    if second_cho.is_none() {
                        if let Some(comp_jong) = combine_jong(first.cho, c.cho) {
                            state = State::ChoJungJong {
                                cho,
                                jung,
                                first,
                                second_cho: Some(c.cho),
                                jong_code: comp_jong,
                            };
                            continue;
                        }
                    }
                    out.push(compose_syllable(cho, jung, jong_code));
                    state = State::Cho(c.cho);
                }
            },
        }
    }

    match state {
        State::Empty => return None,
        State::Cho(_) => return None,
        State::ChoJung(cho, jung) => out.push(compose_syllable(cho, jung, 0)),
        State::ChoJungJong {
            cho,
            jung,
            jong_code,
            ..
        } => out.push(compose_syllable(cho, jung, jong_code)),
    }

    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 영문 자판 입력을 두벌식 한글로 변환한다.
pub fn try_eng_to_kor(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut converted_words = Vec::new();
    for word in trimmed.split_whitespace() {
        converted_words.push(convert_word(word)?);
    }
    if converted_words.is_empty() {
        None
    } else {
        Some(converted_words.join(" "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_eng_to_kor_examples() {
        assert_eq!(try_eng_to_kor("rudtjd").as_deref(), Some("경성"));
        assert_eq!(try_eng_to_kor("dkssud").as_deref(), Some("안녕"));
        assert_eq!(try_eng_to_kor("pdf"), None);
        assert_eq!(try_eng_to_kor("qwer"), None);
        assert_eq!(try_eng_to_kor("dPtks wlqgod").as_deref(), Some("예산 집행"));
        assert_eq!(try_eng_to_kor("dlfrl").as_deref(), Some("일기"));
        assert_eq!(try_eng_to_kor("dlfr").as_deref(), Some("읽"));
        assert_eq!(try_eng_to_kor("rhkr").as_deref(), Some("곽"));
        assert_eq!(try_eng_to_kor("dkssudg"), None);
        assert_eq!(try_eng_to_kor("rudtjd1"), None);
    }
}
