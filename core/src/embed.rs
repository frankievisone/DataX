//! Offline sentence embeddings: port of `engine/audience_engine/embedder.py`.
//!
//! Reads the same model folder (`embedder.json`, `model.onnx`, `vocab.txt`), tokenizes with
//! `tokenizer.rs`, runs the network with tract (pure Rust, so no native ONNX Runtime library
//! has to be shipped), then pools and normalizes exactly as Python does. Python runs the
//! model with onnxruntime; the two give the same vectors to about 1e-5 (`tests/embed.rs`).

use std::path::{Path, PathBuf};

use serde::Deserialize;
use tract_onnx::prelude::*;
use tract_onnx::tract_core::dims;

use crate::tokenizer::WordPiece;

pub const CONFIG: &str = "embedder.json";

#[derive(Debug, Clone, Deserialize)]
pub struct Inputs {
    pub input_ids: String,
    pub attention_mask: String,
    #[serde(default)]
    pub token_type_ids: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Config {
    pub format: u32,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_model")]
    pub model: String,
    #[serde(default = "default_vocab")]
    pub vocab: String,
    #[serde(default = "default_max_len")]
    pub max_len: usize,
    pub dim: usize,
    #[serde(default = "default_pooling")]
    pub pooling: String,
    #[serde(default = "default_true")]
    pub normalize: bool,
    #[serde(default)]
    pub query_prefix: String,
    #[serde(default)]
    pub passage_prefix: String,
    pub inputs: Inputs,
    #[serde(default = "default_output")]
    pub output: String,
}

fn default_model() -> String {
    "model.onnx".into()
}
fn default_vocab() -> String {
    "vocab.txt".into()
}
fn default_max_len() -> usize {
    128
}
fn default_pooling() -> String {
    "mean".into()
}
fn default_true() -> bool {
    true
}
fn default_output() -> String {
    "last_hidden_state".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Query,
    Passage,
}

#[derive(Clone, Copy)]
enum Feed {
    Ids,
    Mask,
    Types,
}

type Plan = std::sync::Arc<TypedRunnableModel>;

pub struct Embedder {
    pub cfg: Config,
    tokenizer: WordPiece,
    plan: Plan,
    feeds: Vec<Feed>,
}

/// The first folder under `data/models/` (by name) that has an `embedder.json`, if any.
pub fn find_model_dir(models_root: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(models_root)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.join(CONFIG).is_file())
        .collect();
    dirs.sort();
    dirs.into_iter().next()
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

impl Embedder {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(dir.join(CONFIG)).map_err(|e| format!("{CONFIG}: {e}"))?;
        let cfg: Config = serde_json::from_str(&text).map_err(|e| format!("{CONFIG}: {e}"))?;
        if cfg.format != 1 {
            return Err(format!("{CONFIG}: unsupported format {}", cfg.format));
        }
        if cfg.pooling != "mean" && cfg.pooling != "cls" {
            return Err(format!("{CONFIG}: pooling must be 'mean' or 'cls'"));
        }
        let tokenizer = WordPiece::from_file(&dir.join(&cfg.vocab))?;

        let mut model = tract_onnx::onnx().model_for_path(dir.join(&cfg.model)).map_err(err)?;
        let tokens = model.sym("T");
        let mut feeds = Vec::new();
        let n_inputs = model.input_outlets().map_err(err)?.len();
        for i in 0..n_inputs {
            let outlet = model.input_outlets().map_err(err)?[i];
            let name = model.node(outlet.node).name.clone();
            let feed = if name == cfg.inputs.input_ids {
                Feed::Ids
            } else if name == cfg.inputs.attention_mask {
                Feed::Mask
            } else if cfg.inputs.token_type_ids.as_deref() == Some(name.as_str()) {
                Feed::Types
            } else {
                return Err(format!("model input {name:?} is not named in {CONFIG}"));
            };
            feeds.push(feed);
            model.set_input_fact(i, i64::fact(dims!(1, tokens)).into()).map_err(err)?;
        }
        let out = model
            .find_outlet_label(&cfg.output)
            .ok_or_else(|| format!("model has no output {:?}", cfg.output))?;
        model.select_output_outlets(&[out]).map_err(err)?;
        let plan = model.into_optimized().map_err(err)?.into_runnable().map_err(err)?;
        Ok(Embedder { cfg, tokenizer, plan, feeds })
    }

    pub fn dim(&self) -> usize {
        self.cfg.dim
    }

    pub fn embed_one(&self, text: &str, kind: Kind) -> Result<Vec<f32>, String> {
        let prefix = match kind {
            Kind::Query => &self.cfg.query_prefix,
            Kind::Passage => &self.cfg.passage_prefix,
        };
        let ids: Vec<i64> = self
            .tokenizer
            .encode(&format!("{prefix}{text}"), self.cfg.max_len)?
            .ids
            .into_iter()
            .map(i64::from)
            .collect();
        let n = ids.len();
        let tensor = |v: Vec<i64>| -> Result<TValue, String> {
            Ok(tract_ndarray::Array2::from_shape_vec((1, n), v).map_err(err)?.into_tensor().into_tvalue())
        };
        let mut inputs: TVec<TValue> = tvec![];
        for f in &self.feeds {
            inputs.push(match f {
                Feed::Ids => tensor(ids.clone())?,
                Feed::Mask => tensor(vec![1; n])?,
                Feed::Types => tensor(vec![0; n])?,
            });
        }
        let out = self.plan.run(inputs).map_err(err)?;
        let hidden = out[0].to_plain_array_view::<f32>().map_err(err)?;
        let shape = hidden.shape().to_vec();
        if shape != [1, n, self.cfg.dim] {
            return Err(format!("model output has shape {shape:?}, expected [1, {n}, {}]", self.cfg.dim));
        }
        // Pool in f64, like Python (float32 output, averaged as float64).
        let mut v = vec![0f64; self.cfg.dim];
        if self.cfg.pooling == "cls" {
            for (d, x) in v.iter_mut().enumerate() {
                *x = hidden[[0, 0, d]] as f64;
            }
        } else {
            for t in 0..n {
                for (d, x) in v.iter_mut().enumerate() {
                    *x += hidden[[0, t, d]] as f64;
                }
            }
            for x in v.iter_mut() {
                *x /= n as f64;
            }
        }
        if self.cfg.normalize {
            let norm = v.iter().map(|x| x * x).sum::<f64>().sqrt();
            if norm > 0.0 {
                for x in v.iter_mut() {
                    *x /= norm;
                }
            }
        }
        Ok(v.into_iter().map(|x| x as f32).collect())
    }
}
